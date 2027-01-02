import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
/**
 * The confirm prompt refuses a non-TTY stdin and Vitest's is not a TTY, so prompt cases must fake
 * one.
 */
import { setStdinIsTty } from '../../stdin-tty.js';
import {
  LEAK_BODY,
  LEAK_BODY_BYTES,
  expectLeakTokenOnlyAtDebug,
  expectV8QuotesLeakToken,
} from '../_json-parse-leak.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationTemplate, ResourceImportInput } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
import type { CfnStackResourceTree } from '../../../src/cli/commands/retire-cfn-stack.js';
import { CdkToolkitBucketMissingError } from '../../../src/assets/cdk-toolkit-bucket.js';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
// With `mockReset: true` an unset mock resolves `undefined`: an unreadable schema, which refuses
// nothing.
const mockDescribeType = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/describe-type.js')>()),
  describeTypeWithThrottleRetry: mockDescribeType,
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => 'cdk-out'),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

const { mockCreateAssetRedirectResolver } = vi.hoisted(() => ({
  mockCreateAssetRedirectResolver: vi.fn(() => async (): Promise<unknown> => undefined),
}));
vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/asset-redirect.js')>()),
  createAssetRedirectResolver: mockCreateAssetRedirectResolver,
  createLazyAssetModeContext: () => ({
    accountId: async () => '111111111111',
    resolveMode: async () => legacyAssetMode.value,
  }),
}));
const legacyAssetMode = vi.hoisted(() => ({
  value: {
    mode: 'cdkd-assets',
    marker: { assetBucket: 'cdkd-assets-111111111111-us-east-1' },
  } as unknown,
}));
const mockLookupCdkToolkitBucket = vi.hoisted(() =>
  vi.fn(async () => 'cdk-hnb659fds-assets-111111111111-us-east-1')
);
vi.mock('../../../src/assets/cdk-toolkit-bucket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/cdk-toolkit-bucket.js')>()),
  lookupCdkToolkitBucket: mockLookupCdkToolkitBucket,
}));

const stsSend = vi.hoisted(() =>
  vi.fn(async () => ({ Account: '123456789012' }))
);
const smSend = vi.hoisted(() => vi.fn(async () => ({ SecretString: 'unused-default' })));
// The ambient client double has no `withRegion`; without an `ssm` key the lookup would TypeError
// instead of rejecting.
const ssmSend = vi.hoisted(() =>
  vi.fn(async () => ({ Parameter: { Value: 'ssm-resolved-value' } }))
);
const cfnSend = vi.hoisted(() =>
  vi.fn<(command: { input: { StackName?: string } }) => Promise<unknown>>()
);
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get cloudFormation() {
      return { send: cfnSend };
    },
    get sts() {
      return { send: stsSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({
    sts: { send: stsSend },
    secretsManager: { send: smSend },
    ssm: { send: ssmSend },
  })),
}));

const mockReadDeployedTemplate = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ Resources: {} }))
);
const mockReadDeployedStackTags = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<Record<string, string>>>(async () => ({}))
);
vi.mock('../../../src/cli/commands/import/deployed-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/import/deployed-properties.js')>()),
  readDeployedTemplate: mockReadDeployedTemplate,
  readDeployedStackTags: mockReadDeployedStackTags,
}));
vi.mock('../../../src/provisioning/stack-tag-targets.js', async (importOriginal) => {
  const { applyStackTags } = await import('../../../src/provisioning/stack-tags.js');
  return {
    ...(await importOriginal<typeof import('../../../src/provisioning/stack-tag-targets.js')>()),
    applyStackTagsToTemplate: vi.fn(
      async (t: CloudFormationTemplate, tags: Record<string, string> | undefined) =>
        applyStackTags(t, tags, () => ({ kind: 'apply', property: 'Tags', shape: 'array' }))
          .template
    ),
  };
});

const mockPrepareRetirement = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ outcome: string; templateUpdated?: boolean }>>()
);
const mockDeleteRetiredStack = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<void>>()
);
const mockGetCfnResourceTree = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<CfnStackResourceTree>>()
);
const mockTryGetCfnResourceMap = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ resources: Map<string, string>; stackId?: string } | null>>()
);
vi.mock('../../../src/cli/commands/retire-cfn-stack.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/retire-cfn-stack.js')>(
    '../../../src/cli/commands/retire-cfn-stack.js'
  );
  return {
    prepareCloudFormationStackRetirement: mockPrepareRetirement,
    deleteRetiredCloudFormationStack: mockDeleteRetiredStack,
    findReplacedCfnResources: actual.findReplacedCfnResources,
    SUPERSEDED_COPY_HINT: actual.SUPERSEDED_COPY_HINT,
    cfnFailureText: actual.cfnFailureText,
    getCloudFormationResourceTree: mockGetCfnResourceTree,
    tryGetCloudFormationResourceMap: mockTryGetCfnResourceMap,
    NESTED_STACK_RESOURCE_TYPE: actual.NESTED_STACK_RESOURCE_TYPE,
  };
});

const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockGetState = vi.fn<
  (
    s: string,
    r: string
  ) => Promise<{ state: unknown; etag: string; migrationPending?: boolean } | null>
>();
const existingRecord = (stackName: string) => ({
  version: 19,
  stackName,
  region: 'us-east-1',
  resources: {},
  outputs: {},
  lastModified: 1,
});
/** What a primed read answered, answered again under the lock as S3 would. */
const answered = new Map<string, Awaited<ReturnType<typeof mockGetState>>>();
async function readState(stack: string, region: string) {
  const answer = (await mockGetState(stack, region)) ?? null;
  if (answer !== null) answered.set(`${stack}|${region}`, answer);
  return answer ?? answered.get(`${stack}|${region}`) ?? null;
}
const mockSaveState = vi.fn<(...args: unknown[]) => Promise<string>>();
const mockListStacks = vi.fn<() => Promise<{ stackName: string; region?: string }[]>>();
const mockStackInstanceIdForFirstWrite = vi.fn<(...args: unknown[]) => Promise<string>>(async () => '00000000-0000-4000-8000-000000000000');
const mockPeekStackInstanceSibling = vi.fn<
  (...args: unknown[]) => Promise<{ stackInstanceId: string; stackIdFromInstance: boolean } | null>
>();
const mockMarkRollbackJournalImported = vi.fn<(...args: unknown[]) => Promise<string[]>>();
const registry = vi.hoisted(() => ({
  getRegistryMarker: vi.fn(async () => null),
  claimRegistryMarker: vi.fn(async () => 'claimed' as const),
  listTopLevelPrefixes: vi.fn(async () => [] as string[]),
}));
const mockLoadRollbackJournal = vi.hoisted(() => vi.fn<(stack: string, region: string) => Promise<unknown>>());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    prefix: 'cdkd',
    destroyClient: vi.fn(),
    verifyBucketExists: mockVerifyBucketExists,
    getState: readState,
    saveState: mockSaveState,
    listStacks: mockListStacks,
    stackInstanceIdForFirstWrite: mockStackInstanceIdForFirstWrite,
    peekStackInstanceSibling: mockPeekStackInstanceSibling,
    markRollbackJournalImported: mockMarkRollbackJournalImported,
    loadRollbackJournal: mockLoadRollbackJournal,
    getRegistryMarker: registry.getRegistryMarker,
    claimRegistryMarker: registry.claimRegistryMarker,
    listTopLevelPrefixes: registry.listTopLevelPrefixes,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
// `getLockInfo` must be mocked: if it throws, the catch swallows it and the degraded wording still
// matches.
const mockGetLockInfo = vi.fn<() => Promise<unknown>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: mockAcquireLock,
    getLockInfo: mockGetLockInfo,
    releaseLock: mockReleaseLock,
  })),
}));

const mockSynthesize = vi.fn<() => Promise<unknown>>();
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const mockHasProvider = vi.hoisted(() => vi.fn<(t: string) => boolean>());
const mockGetProvider = vi.hoisted(() => vi.fn<(t: string) => unknown>());
const mockGetProviderFor = vi.hoisted(() =>
  vi.fn<(input: { resourceType: string }) => unknown>()
);
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    hasProvider: mockHasProvider,
    getProvider: mockGetProvider,
    getProviderFor: mockGetProviderFor,
    ccRouteUnavailableReason: () => undefined,
    allowUnsupportedProperties: mockAllowUnsupportedProperties,
  })),
}));
const mockAllowUnsupportedProperties = vi.hoisted(() => vi.fn());

const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question: readlineQuestion,
    close: readlineClose,
  })),
}));

const elbv2Send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async () => {
  const actual = await vi.importActual('@aws-sdk/client-elastic-load-balancing-v2');
  return {
    ...actual,
    ElasticLoadBalancingV2Client: vi.fn(() => ({
      send: elbv2Send,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import { resolveExplicitPhysicalId } from '../../../src/provisioning/import-helpers.js';
import { createImportCommand } from '../../../src/cli/commands/import.js';
import {
  expectedNestedStackTags,
  nestedRowsNeedingTagRun,
} from '../../../src/deployment/nested-stack-tags.js';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { stageLoadError } from '../../../src/synthesis/failed-stages.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { stackIdTailFromInstanceId } from '../../../src/state/stack-id-tail.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

function captureStdout(): { output: string[]; restore: () => void } {
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runImport(args: string[]): Promise<string> {
  // Called directly on the import command, a leading 'import' would parse as the [stack]
  // positional.
  const realArgs = args[0] === 'import' ? args.slice(1) : args;
  const cap = captureStdout();
  try {
    const cmd = createImportCommand();
    cmd.exitOverride();
    await cmd.parseAsync(realArgs, { from: 'user' });
  } finally {
        cap.restore();
  }
  return cap.output.join('');
}

async function runPartialImport(args: string[]): Promise<void> {
  await expect(runImport(args)).rejects.toThrow('process.exit-mock');
  expect(vi.mocked(process.exit)).toHaveBeenLastCalledWith(2);
}

function template(resources: CloudFormationTemplate['Resources']): CloudFormationTemplate {
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Resources: resources,
  };
}

function stackInfo(name: string, tmpl: CloudFormationTemplate, region = 'us-east-1') {
  return {
    stackName: name,
    displayName: name,
    artifactId: name,
    template: tmpl,
    dependencyNames: [], dependencyIds: [],
    region,
  };
}

let originalIsTTY: boolean | undefined;
beforeEach(() => {
  originalIsTTY = process.stdin.isTTY;
  setStdinIsTty(true);
});
afterEach(() => {
  setStdinIsTty(originalIsTTY);
});

describe('cdkd import', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockVerifyBucketExists.mockReset();
    mockVerifyBucketExists.mockResolvedValue();
    answered.clear();
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(null);
    mockSaveState.mockReset();
    mockSaveState.mockResolvedValue('"new-etag"');
    mockListStacks.mockReset();
    mockListStacks.mockResolvedValue([]);
    mockMarkRollbackJournalImported.mockReset();
    mockMarkRollbackJournalImported.mockResolvedValue([]);
    mockAcquireLock.mockReset();
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockReset();
    mockReleaseLock.mockResolvedValue();
    mockSynthesize.mockReset();
    mockHasProvider.mockReset();
    mockGetProvider.mockReset();
    mockGetProviderFor.mockReset();
    mockGetProviderFor.mockImplementation(({ resourceType }: { resourceType: string }) => ({
      provider: mockGetProvider(resourceType),
      provisionedBy: 'sdk',
    }));
    readlineQuestion.mockReset();
    readlineClose.mockReset();
    mockPrepareRetirement.mockReset();
    mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });
    mockDeleteRetiredStack.mockReset();
    mockDeleteRetiredStack.mockResolvedValue(undefined);
    mockGetCfnResourceTree.mockReset();
    mockGetCfnResourceTree.mockResolvedValue({
      stackName: 'S',
      physicalId: 'S',
      resources: new Map(),
      nested: new Map(),
    });
    mockTryGetCfnResourceMap.mockReset();
    mockTryGetCfnResourceMap.mockResolvedValue(null);
    mockReadDeployedTemplate.mockReset();
    mockReadDeployedTemplate.mockResolvedValue({ Resources: {} });
    mockReadDeployedStackTags.mockReset();
    mockReadDeployedStackTags.mockResolvedValue({});
    cfnSend.mockReset();
    // Default is "stack does not exist": `{ Parameters: [] }` would make every declared parameter
    // divergent.
    cfnSend.mockImplementation(async (command) => {
      const err = new Error(`Stack with id ${command.input.StackName ?? ''} does not exist`);
      err.name = 'ValidationError';
      throw err;
    });
    errorSpy.mockReset();
    infoSpy.mockReset();
    warnSpy.mockReset();
    debugSpy.mockReset();
    stsSend.mockClear();
    // `mockClear` keeps implementations, so a case's rejecting `ssmSend` would leak into later
    // tests.
    ssmSend.mockReset();
    ssmSend.mockImplementation(async () => ({ Parameter: { Value: 'ssm-resolved-value' } }));
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  it('rejects when CDK app is not configured', async () => {
    const cl = await import('../../../src/cli/config-loader.js');
    (cl.resolveApp as unknown as { mockReturnValueOnce: (v: undefined) => void }).mockReturnValueOnce(undefined);

    await expect(runImport(['import'])).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/requires a CDK app/);
  });

  it('refuses when the lock is held (acquireLock resolves false)', async () => {
    const cdkBucket = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: { BucketName: 'b', DataUrl: `s3://${cdkBucket}/k.zip` },
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    }));
    mockAcquireLock.mockResolvedValue(false);
    mockGetLockInfo.mockResolvedValue({
      owner: 'other@host:1',
      operation: 'deploy',
      expiresAt: Date.now() + 600_000,
    });

    await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
    const importMsg = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(importMsg).toMatch(/Could not acquire lock/);
    expect(importMsg).toContain('held by other@host:1');
    expect(importMsg).toMatch(/cdkd force-unlock \S+ --stack-region \S+ --state-bucket test-bucket/);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  describe('the top-level required pre-flight (go-to-k/cdkd#7580)', () => {
    const profile = (properties: Record<string, unknown>) =>
      template({
        Profile: {
          Type: 'AWS::IAM::InstanceProfile',
          Properties: { InstanceProfileName: 'p', ...properties },
          Metadata: { 'aws:cdk:path': 'S/Profile' },
        },
      });
    let providerImport: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      providerImport = vi.fn(async () => ({ physicalId: 'p', attributes: {} }));
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({ import: providerImport }));
    });

    it('refuses a missing key before the dispatch reads AWS, on --dry-run too', async () => {
      for (const extra of [[], ['--dry-run']]) {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', profile({}))] });
        errorSpy.mockClear();
        await expect(runImport(['import', '--app', 'x', '--yes', ...extra])).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0]);
        expect(message).toContain('Profile (AWS::IAM::InstanceProfile): missing required property Roles');
        expect(message).toContain('nothing was imported and cdkd state was not written');
      }
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('refuses an AWS::NoValue before the dispatch', async () => {
      mockSynthesize.mockResolvedValue({
        stacks: [stackInfo('S', profile({ Roles: { Ref: 'AWS::NoValue' } }))],
      });
      await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('missing required property Roles');
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('refuses an Fn::If the evaluated conditions resolve to AWS::NoValue, before the state write', async () => {
      const withCondition = (equal: boolean): CloudFormationTemplate => ({
        ...profile({ Roles: { 'Fn::If': ['HasRoles', ['r'], { Ref: 'AWS::NoValue' }] } }),
        Conditions: { HasRoles: { 'Fn::Equals': ['a', equal ? 'a' : 'b'] } },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', withCondition(false))] });
      await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
      const message = String(errorSpy.mock.calls[0]?.[0]);
      expect(message).toContain('missing required property Roles');
      expect(message).toContain('so cdkd state was not written.');
      expect(providerImport).toHaveBeenCalledTimes(1);
      expect(mockSaveState).not.toHaveBeenCalled();

      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', withCondition(true))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('skips a resource whose Condition is false, as deploy does', async () => {
      const tmpl: CloudFormationTemplate = {
        ...template({ Profile: { ...profile({}).Resources['Profile']!, Condition: 'Never' } }),
        Conditions: { Never: { 'Fn::Equals': ['a', 'b'] } },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('checks only the rows a selective import records', async () => {
      const tmpl = template({
        ...profile({ Roles: ['r'] }).Resources,
        Other: {
          Type: 'AWS::IAM::InstanceProfile',
          Properties: { InstanceProfileName: 'o' },
          Metadata: { 'aws:cdk:path': 'S/Other' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      await runImport(['import', '--app', 'x', '--yes', '--resource', 'Profile=p']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });
  });

  describe('the undeclared-property pre-flight (go-to-k/cdkd#7590)', () => {
    const BOGUS = 'CdkdBogus7590';
    const liveSchema = (...extra: string[]) => ({
      Schema: JSON.stringify({
        properties: Object.fromEntries(
          ['InstanceProfileName', 'Path', 'Roles', 'Arn', ...extra].map((k) => [k, {}])
        ),
      }),
    });
    const profile = (properties: Record<string, unknown>, id = 'Profile') =>
      template({
        [id]: {
          Type: 'AWS::IAM::InstanceProfile',
          Properties: { InstanceProfileName: 'p', Roles: ['r'], ...properties },
          Metadata: { 'aws:cdk:path': `S/${id}` },
        },
      });
    let providerImport: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      providerImport = vi.fn(async () => ({ physicalId: 'p', attributes: {} }));
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({ import: providerImport }));
      mockDescribeType.mockResolvedValue(liveSchema());
    });

    it('refuses an undeclared key before the dispatch reads AWS, on --dry-run too', async () => {
      for (const extra of [[], ['--dry-run']]) {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', profile({ [BOGUS]: 'x' }))] });
        errorSpy.mockClear();
        await expect(runImport(['import', '--app', 'x', '--yes', ...extra])).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0]);
        expect(message).toContain(`Profile (AWS::IAM::InstanceProfile): property ${BOGUS}`);
        expect(message).toContain(
          'so nothing was imported and cdkd state was not written. Neither'
        );
      }
      expect(mockDescribeType).toHaveBeenCalledWith('AWS::IAM::InstanceProfile');
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('imports a key the live registry schema declares (published after the snapshot)', async () => {
      mockDescribeType.mockResolvedValue(liveSchema(BOGUS));
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', profile({ [BOGUS]: 'x' }))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(providerImport).toHaveBeenCalledTimes(1);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('imports when the live registry schema cannot be read', async () => {
      mockDescribeType.mockRejectedValue(
        Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
      );
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', profile({ [BOGUS]: 'x' }))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('makes no DescribeType call for a template without an undeclared key', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', profile({}))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockDescribeType).not.toHaveBeenCalled();
    });

    it('decides an Fn::If key with the evaluated conditions, before the state write', async () => {
      const withCondition = (equal: boolean): CloudFormationTemplate => ({
        ...profile({ [BOGUS]: { 'Fn::If': ['HasKey', 'x', { Ref: 'AWS::NoValue' }] } }),
        Conditions: { HasKey: { 'Fn::Equals': ['a', equal ? 'a' : 'b'] } },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', withCondition(true))] });
      await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
      const message = String(errorSpy.mock.calls[0]?.[0]);
      expect(message).toContain(`property ${BOGUS}`);
      expect(message).toContain('so cdkd state was not written. Neither');
      expect(providerImport).toHaveBeenCalledTimes(1);
      expect(mockSaveState).not.toHaveBeenCalled();

      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', withCondition(false))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('imports an Fn::If key whose condition the resolution could not evaluate', async () => {
      const tmpl: CloudFormationTemplate = {
        ...profile({ [BOGUS]: { 'Fn::If': ['HasKey', 'x', { Ref: 'AWS::NoValue' }] } }),
        Conditions: { HasKey: { 'Fn::Equals': [{ 'Fn::Select': [5, ['a']] }, 'a'] } },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockDescribeType).not.toHaveBeenCalled();
    });

    it('skips a resource whose Condition is not decided true, as deploy does', async () => {
      for (const [equal, refused] of [
        [false, false],
        [true, true],
      ] as const) {
        const tmpl: CloudFormationTemplate = {
          ...template({
            Profile: { ...profile({ [BOGUS]: 'x' }).Resources['Profile']!, Condition: 'Keep' },
          }),
          Conditions: { Keep: { 'Fn::Equals': ['a', equal ? 'a' : 'b'] } },
        };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockSaveState.mockClear();
        errorSpy.mockClear();
        if (refused) {
          await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
          expect(String(errorSpy.mock.calls[0]?.[0])).toContain('so cdkd state was not written.');
          expect(mockSaveState).not.toHaveBeenCalled();
        } else {
          await runImport(['import', '--app', 'x', '--yes']);
          expect(mockSaveState).toHaveBeenCalledTimes(1);
        }
      }
    });

    it('checks only the rows a selective import records', async () => {
      const tmpl = template({
        ...profile({}).Resources,
        ...profile({ [BOGUS]: 'x' }, 'Other').Resources,
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      await runImport(['import', '--app', 'x', '--yes', '--resource', 'Profile=p']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockDescribeType).not.toHaveBeenCalled();
    });
  });

  it('rejects auto-mode import when state already exists without --force', async () => {
    const tmpl = template({
      MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 2,
        stackName: 'S',
        region: 'us-east-1',
        resources: {},
        outputs: {},
        lastModified: 0,
      },
      etag: '"existing-etag"',
    });

    await expect(runImport(['import', '--app', 'x'])).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/State already exists.*--force/);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/--resource '<id>'='<physicalId>'/);
  });

  it('names no payload stack name, region or logical id beside --force / --resource on the state-exists, unknown-override and overwrite refusals (go-to-k/cdkd#4226)', async () => {
    const refusal = async (args: string[]): Promise<string> => {
      errorSpy.mockClear();
      await expect(runImport(args)).rejects.toThrow();
      return String(errorSpy.mock.calls[0]?.[0]);
    };
    const existing = (stackName: string, region: string) => ({
      state: { version: 2, stackName, region, resources: {}, outputs: {}, lastModified: 0 },
      etag: '"e"',
    });
    const bucket = (id: string) =>
      template({ [id]: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/B' } } });
    for (const { value } of PASTE_PAYLOADS) {
      const messages: string[] = [];
      for (const [name, region] of [
        [value, 'us-east-1'],
        ['S', value],
      ] as const) {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo(name, bucket('B'), region)] });
        mockGetState.mockResolvedValueOnce(existing(name, region));
        const m = await refusal(['import', '--app', 'x']);
        expect(m, value).toContain('State already exists for ');
        expect(m, value).toContain("--resource '<id>'='<physicalId>'");
        messages.push(m);
      }
      mockHasProvider.mockReturnValue(true);
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', bucket(value))] });
      const byTemplateId = await refusal(['import', '--app', 'x', '--resource', 'Typo=foo', '--yes']);
      expect(byTemplateId, value).toContain(
        'Available IDs: a logical id that is not a plain identifier'
      );
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo(value, bucket('B'))] });
      const byStack = await refusal(['import', '--app', 'x', '--resource', 'Typo=foo', '--yes']);
      expect(byStack, value).toContain(
        'not in the synthesized template for a stack whose name is not a plain identifier.'
      );
      messages.push(byTemplateId, byStack);
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', bucket(value))] });
      mockGetState.mockResolvedValueOnce({
        state: {
          ...existing('S', 'us-east-1').state,
          resources: {
            [value]: {
              physicalId: 'old',
              resourceType: 'AWS::S3::Bucket',
              properties: {},
              attributes: {},
              dependencies: [],
            },
          },
        },
        etag: '"e"',
      });
      const byConflict = await refusal(['import', '--app', 'x', '--resource', `${value}=new`, '--yes']);
      expect(byConflict, value).toContain(
        'already in state: a logical id that is not a plain identifier.'
      );
      messages.push(byConflict);
      withPasteDir((dir) => {
        for (const m of messages) {
          expectNoCommandBesideDisplay(m, value);
          expect(spansThatRun(m, dir), `${value}: ${m}`).toEqual([]);
        }
      });
    }
  }, 120_000);

  it('records the PRE-rewrite asset references in state while still rewriting the template (#1652)', async () => {
    const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
    const cdkBucket = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const cdkdBucket = 'cdkd-assets-111111111111-us-east-1';
    const map = buildAssetRedirectMap(
      {
        version: '38.0.0',
        files: {
          aaaa1111: {
            displayName: 'Code',
            source: { path: 'asset.aaaa1111', packaging: 'zip' },
            destinations: { d1: { bucketName: cdkBucket, objectKey: 'k.zip' } },
          },
        },
        dockerImages: {},
      },
      {
        assetBucket: cdkdBucket,
        containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
        assetSupportVersion: 1,
        createdAt: '2026-07-15T00:00:00.000Z',
      },
      '111111111111',
      'us-east-1'
    );
    mockCreateAssetRedirectResolver.mockReturnValueOnce(async () => map);

    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: { BucketName: 'b', DataUrl: `s3://${cdkBucket}/k.zip` },
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    }));

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { properties: Record<string, unknown> }> },
    ];
    expect(state.resources['MyBucket']!.properties['DataUrl']).toBe(`s3://${cdkBucket}/k.zip`);
    expect(
      (tmpl.Resources['MyBucket']!.Properties as Record<string, unknown>)['DataUrl']
    ).toBe(`s3://${cdkdBucket}/k.zip`);
    const noticeCall = infoSpy.mock.calls.find((c) =>
      String(c[0]).includes('recorded in state at their pre-rewrite')
    );
    expect(noticeCall).toBeDefined();
  });

  async function importLegacyStack(): Promise<{
    state: Record<string, unknown>;
    tmpl: CloudFormationTemplate;
  }> {
    const tmpl = {
      ...template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: { BucketName: 'b', DataBucket: { Ref: 'BucketP' } },
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      }),
      Parameters: { BucketP: { Type: 'String' }, KeyP: { Type: 'String' }, HashP: { Type: 'String' } },
    } as CloudFormationTemplate;
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          ...stackInfo('S', tmpl),
          legacyAssets: {
            assemblyDir: '/tmp/cdk.out',
            entries: [
              {
                packaging: 'zip',
                id: 'h',
                path: 'asset.h',
                sourceHash: 'h',
                s3BucketParameter: 'BucketP',
                s3KeyParameter: 'KeyP',
                artifactHashParameter: 'HashP',
              },
            ],
          },
        },
      ],
    });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    }));
    await runImport(['import', '--app', 'x', '--yes']);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { properties: Record<string, unknown> }> },
    ];
    return { state: state.resources['MyBucket']!.properties, tmpl };
  }

  it('binds LegacyStackSynthesizer asset parameters: cdkd storage live, the CDK toolkit bucket in state (#6421)', async () => {
    const { state, tmpl } = await importLegacyStack();
    expect(state['DataBucket']).toBe('cdk-hnb659fds-assets-111111111111-us-east-1');
    expect(tmpl.Parameters!['BucketP']!.Default).toBe('cdkd-assets-111111111111-us-east-1');
  });

  it('records the cdkd storage values when no CDK toolkit stack answers (#6421)', async () => {
    const { resetLegacyToolkitBucketCache } = await import(
      '../../../src/assets/legacy-synthesizer-assets.js'
    );
    resetLegacyToolkitBucketCache();
    mockLookupCdkToolkitBucket.mockRejectedValueOnce(
      new CdkToolkitBucketMissingError('no CDKToolkit stack')
    );
    const { state } = await importLegacyStack();
    expect(state['DataBucket']).toBe('cdkd-assets-111111111111-us-east-1');
    expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'No CDKToolkit stack in us-east-1: recording the cdkd asset storage values'
    );
  });

  it('fails the import when the toolkit lookup fails for any other reason (#6421)', async () => {
    const { AssetError } = await import('../../../src/utils/error-handler.js');
    const { resetLegacyToolkitBucketCache } = await import(
      '../../../src/assets/legacy-synthesizer-assets.js'
    );
    resetLegacyToolkitBucketCache();
    mockLookupCdkToolkitBucket.mockRejectedValueOnce(new AssetError('AccessDenied'));
    await expect(importLegacyStack()).rejects.toThrow();
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('records the toolkit bucket in state and template alike in legacy mode (#6421)', async () => {
    legacyAssetMode.value = { mode: 'legacy' };
    try {
      const { state, tmpl } = await importLegacyStack();
      expect(state['DataBucket']).toBe('cdk-hnb659fds-assets-111111111111-us-east-1');
      expect(tmpl.Parameters!['BucketP']!.Default).toBe('cdk-hnb659fds-assets-111111111111-us-east-1');
    } finally {
      legacyAssetMode.value = {
        mode: 'cdkd-assets',
        marker: { assetBucket: 'cdkd-assets-111111111111-us-east-1' },
      };
    }
  });

  it("ends on a cdkd diff that carries the run's --aws-emulator (go-to-k/cdkd#6245)", async () => {
    const { buildProgram } = await import('../../../src/cli/program.js');
    const { setPasteableRunFlags, setPasteableVerbFlags } = await import(
      '../../../src/utils/pasteable-run-context.js'
    );
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: { BucketName: 'b' },
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    }));
    buildProgram();
    setPasteableRunFlags({ awsEmulator: 'https://127.0.0.1:9493' });
    try {
      await runImport(['import', '--app', 'x', '--yes']);
    } finally {
      setPasteableRunFlags({});
      setPasteableVerbFlags(undefined);
    }
    const line = infoSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes('resource(s) imported'));
    expect(line).toBe(
      '  1 resource(s) imported. See how the imported state lines up with the template with: ' +
        'cdkd diff --aws-emulator=https://127.0.0.1:9493'
    );
  });

  it('records the PRE-rewrite value when the asset reference comes from a Parameter Default (#1652)', async () => {
    const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
    const cdkBucket = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const cdkdBucket = 'cdkd-assets-111111111111-us-east-1';
    const map = buildAssetRedirectMap(
      {
        version: '38.0.0',
        files: {
          aaaa1111: {
            displayName: 'Code',
            source: { path: 'asset.aaaa1111', packaging: 'zip' },
            destinations: { d1: { bucketName: cdkBucket, objectKey: 'k.zip' } },
          },
        },
        dockerImages: {},
      },
      {
        assetBucket: cdkdBucket,
        containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
        assetSupportVersion: 1,
        createdAt: '2026-07-15T00:00:00.000Z',
      },
      '111111111111',
      'us-east-1'
    );
    mockCreateAssetRedirectResolver.mockReturnValueOnce(async () => map);

    const tmpl: CloudFormationTemplate = {
      AWSTemplateFormatVersion: '2010-09-09',
      Parameters: {
        AssetParametersaaaa1111S3Bucket: { Type: 'String', Default: cdkBucket },
      },
      Resources: {
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {
            BucketName: 'b',
            AssetBucket: { Ref: 'AssetParametersaaaa1111S3Bucket' },
          },
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      },
    };
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    }));

    await runImport(['import', '--app', 'x', '--yes']);

    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { properties: Record<string, unknown> }> },
    ];
    expect(state.resources['MyBucket']!.properties['AssetBucket']).toBe(cdkBucket);
    expect(tmpl.Parameters!['AssetParametersaaaa1111S3Bucket']!.Default).toBe(cdkdBucket);
  });

  it('persists the {{resolve:...}} expression, not the plaintext, for an imported secret property (GHSA fix)', async () => {
    const secretPlaintext = 'imported-super-secret';
    // Must be valid JSON for the JSON_KEY, else the reference is refused and the assertions pass
    // without redaction.
    smSend.mockResolvedValueOnce({
      SecretString: JSON.stringify({ client_secret: secretPlaintext }),
    });

    const secretExpr = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';
    const tmpl: CloudFormationTemplate = {
      AWSTemplateFormatVersion: '2010-09-09',
      Resources: {
        Idp: {
          Type: 'AWS::Cognito::UserPoolIdentityProvider',
          Properties: {
            ProviderName: 'oidc',
            ProviderType: 'OIDC',
            UserPoolId: 'us-east-1_pool',
            ProviderDetails: { client_id: 'public-id', client_secret: secretExpr },
          },
          Metadata: { 'aws:cdk:path': 'S/Idp' },
        },
      },
    };
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
    }));

    await runImport(['import', '--app', 'x', '--yes']);

    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { properties: Record<string, unknown> }> },
    ];
    // The raw form equals the redacted form, so also assert that resolution was not refused, not
    // just fetched.
    expect(smSend).toHaveBeenCalled();
    expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
      'Failed to resolve intrinsics in Properties'
    );

    const details = state.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>;
    expect(details['client_secret']).toBe(secretExpr);
    expect(details['client_id']).toBe('public-id');
    expect(JSON.stringify(state)).not.toContain(secretPlaintext);
  });

  it('keeps each imported leaf on ITS OWN expression when two references share a value (#1910)', async () => {
    const secretPlaintext = 'imported-super-secret';
    // Two distinct secret ids: version stages of one id share a fetch, leaving the second leaf
    // raw.
    smSend.mockResolvedValueOnce({ SecretString: secretPlaintext });
    smSend.mockResolvedValueOnce({ SecretString: secretPlaintext });

    const exprPlain = '{{resolve:secretsmanager:secret-one:SecretString::}}';
    const exprStaged = '{{resolve:secretsmanager:secret-two:SecretString::}}';
    const tmpl: CloudFormationTemplate = {
      AWSTemplateFormatVersion: '2010-09-09',
      Resources: {
        Idp: {
          Type: 'AWS::Cognito::UserPoolIdentityProvider',
          Properties: {
            ProviderName: 'oidc',
            ProviderType: 'OIDC',
            UserPoolId: 'us-east-1_pool',
            ProviderDetails: { plain: exprPlain, staged: exprStaged },
          },
          Metadata: { 'aws:cdk:path': 'S/Idp' },
        },
      },
    };
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation(() => ({
      import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
    }));

    await runImport(['import', '--app', 'x', '--yes']);

    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { properties: Record<string, unknown> }> },
    ];
    expect(smSend).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
      'Failed to resolve intrinsics in Properties'
    );

    const details = state.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>;
    expect(details['plain']).toBe(exprPlain);
    expect(details['staged']).toBe(exprStaged);
    expect(JSON.stringify(state)).not.toContain(secretPlaintext);
  });

  it('names no byte of an unparseable nested-stack template in the refusal (issue #5254)', async () => {
    expectV8QuotesLeakToken();
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-5254-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(childTemplatePath, LEAK_BODY);
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'p', attributes: {} })),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            { stackName: childArn, physicalId: childArn, resources: new Map(), nested: new Map() },
          ],
        ]),
      });

      await expect(
        runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls.flat().map(String).join('\n')).toContain(
        `Failed to parse nested-stack template for 'Child' at ${childTemplatePath}: ` +
          `invalid JSON; ${LEAK_BODY_BYTES} byte(s) read`
      );
      expectLeakTokenOnlyAtDebug({ debug: debugSpy, info: infoSpy, warn: warnSpy, error: errorSpy });
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it.each([
    ['writes nothing for the root when a nested stack has an unsettled access key hold (#9008)', true],
    ['writes nothing for a nested stack whose hold went unsettled after the first check (#9008)', false],
  ])('%s', async (_l, unsettledAtFirst) => {
    let childReads = 0;
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-deployed-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            ChildPolicy: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: 'p', PolicyDocument: {}, Description: 'synth' },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'synth-url' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      const childImport = vi.fn(
        async (_input: {
          logicalId: string;
          properties: Record<string, unknown>;
          knownPhysicalIdFromCloudFormation?: boolean;
        }) => ({
          physicalId: 'p',
          attributes: {},
        })
      );
      mockGetProvider.mockReturnValue({ import: childImport });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([['ChildPolicy', 'p']]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                ChildPolicy: {
                  Type: 'AWS::IAM::Policy',
                  Properties: { PolicyName: 'p', PolicyDocument: {}, Description: 'deployed' },
                },
              },
            }
          : {
              Resources: {
                Child: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'deployed-url' },
                },
              },
            }
      );

      const key = { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } };
      mockGetState.mockImplementation((async (stackName: string) =>
        stackName !== 'P~Child'
          ? null
          : {
              etag: 'e',
              state: {
                version: 19,
                stackName,
                region: 'us-east-1',
                parentStack: 'P',
                resources: { Key: key },
                ...((unsettledAtFirst || childReads++ > 0) && {
                  supersededResources: [
                    { logicalId: 'Key', supersededAt: 1, state: key, heldForCredentialReaders: { holders: [] } },
                  ],
                }),
                outputs: {},
                lastModified: 1,
              },
            }) as never);
      mockLoadRollbackJournal.mockImplementation((async (stackName: string) =>
        stackName !== 'P~Child'
          ? null
          : {
              segments: [
                {
                  timestamp: 1,
                  operations: [
                    {
                      logicalId: 'Key',
                      changeType: 'UPDATE',
                      resourceType: 'AWS::IAM::AccessKey',
                      physicalId: 'AKIANEWEXAMPLE',
                      readersPresent: true,
                      readerStarted: true,
                      startedReaders: ['Fn'],
                      previousState: { ...key, physicalId: 'AKIAOLDEXAMPLE' },
                    },
                  ],
                },
              ],
            }) as never);
      await expect(
        runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();
      expect(mockSaveState.mock.calls.map((c) => c[0])).toEqual(unsettledAtFirst ? [] : ['P']);
      expect(childImport).not.toHaveBeenCalled();
      expect(mockLoadRollbackJournal.mock.calls.map((c) => (c as unknown[])[0])).toContain('P~Child');
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it("records a nested child's properties from the CHILD's deployed template, and the parent's nested row from the parent's (#6840, #7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-deployed-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            ChildPolicy: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: 'p', PolicyDocument: {}, Description: 'synth' },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'synth-url' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      const childImport = vi.fn(
        async (_input: {
          logicalId: string;
          properties: Record<string, unknown>;
          knownPhysicalIdFromCloudFormation?: boolean;
        }) => ({
          physicalId: 'p',
          attributes: {},
        })
      );
      mockGetProvider.mockReturnValue({ import: childImport });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([['ChildPolicy', 'p']]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                ChildPolicy: {
                  Type: 'AWS::IAM::Policy',
                  Properties: { PolicyName: 'p', PolicyDocument: {}, Description: 'deployed' },
                },
              },
            }
          : {
              Resources: {
                Child: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'deployed-url' },
                },
              },
            }
      );

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(mockReadDeployedTemplate.mock.calls.map((c) => c[1])).toEqual(['P', childArn]);
      const saves = mockSaveState.mock.calls as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ][];
      const parent = saves.find((c) => c[0] === 'P')!;
      const child = saves.find((c) => c[0] === 'P~Child')!;
      expect(parent[2].resources['Child']!.properties['TemplateURL']).toBe('deployed-url');
      expect(child[2].resources['ChildPolicy']!.properties['Description']).toBe('deployed');
      const childCall = childImport.mock.calls.find((c) => c[0].logicalId === 'ChildPolicy');
      expect(childCall![0].properties['Description']).toBe('deployed');
      expect(childCall![0].knownPhysicalIdFromCloudFormation).toBe(true);
      expect(
        (childCall![0] as { cloudFormationDeployedProperties?: unknown }).cloudFormationDeployedProperties
      ).toEqual({ PolicyName: 'p', PolicyDocument: {}, Description: 'deployed' });
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it("adopts a nested child's resource only the CHILD's deployed template declares, and counts one it cannot (#7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-deployed-only-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ Resources: { ChildQueue: { Type: 'AWS::SQS::Queue' } } })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      const childImport = vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => ({
        physicalId: input.knownPhysicalId ?? input.logicalId,
        attributes: {},
      }));
      mockGetProvider.mockReturnValue({ import: childImport });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([
                ['ChildQueue', 'https://sqs/q'],
                ['RemovedTopic', 'arn:aws:sns:us-east-1:123:removed'],
                ['RemovedImports', 'arn:aws:sns:us-east-1:123:imports'],
              ]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                ChildQueue: { Type: 'AWS::SQS::Queue' },
                RemovedTopic: {
                  Type: 'AWS::SNS::Topic',
                  Properties: { DisplayName: 'd' },
                  DeletionPolicy: 'Retain',
                },
                RemovedImports: {
                  Type: 'AWS::SNS::Topic',
                  Properties: { DisplayName: { 'Fn::ImportValue': 'x' } },
                },
              },
            }
          : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
      );

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const saves = mockSaveState.mock.calls as unknown as [
        string,
        string,
        { resources: Record<string, Record<string, unknown>> },
      ][];
      const child = saves.find((c) => c[0] === 'P~Child')!;
      expect(Object.keys(child[2].resources).sort()).toEqual(['ChildQueue', 'RemovedTopic']);
      expect(child[2].resources['RemovedTopic']).toMatchObject({
        physicalId: 'arn:aws:sns:us-east-1:123:removed',
        properties: { DisplayName: 'd' },
        deletionPolicy: 'Retain',
      });
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain(
        'RemovedImports (AWS::SNS::Topic, arn:aws:sns:us-east-1:123:imports) in P~Child was removed from the code'
      );
      expect(mockDeleteRetiredStack).toHaveBeenCalledWith('P', expect.anything(), 1);
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it("records a nested child's removed resource with the policy it had BEFORE cdkd's Retain update (#7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-pre-retain-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(childTemplatePath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo('P', template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } })),
            nestedTemplates: { Child: childTemplatePath },
          },
        ],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
          physicalId: input.knownPhysicalId ?? 'none',
          attributes: {},
        })),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([
                ['Q', 'q'],
                ['Gone', 'arn:gone'],
              ]),
              nested: new Map(),
            },
          ],
        ]),
      });
      let injected = false;
      mockPrepareRetirement.mockImplementation(async () => {
        injected = true;
        return { outcome: 'ready', templateUpdated: false };
      });
      const policies = (): Record<string, string> =>
        injected ? { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' } : {};
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                Q: { Type: 'AWS::SQS::Queue', ...policies() },
                Gone: { Type: 'AWS::SNS::Topic', ...policies() },
              },
            }
          : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
      );

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const child = (
        mockSaveState.mock.calls as unknown as [string, string, { resources: Record<string, Record<string, unknown>> }][]
      ).find((c) => c[0] === 'P~Child')!;
      expect(child[2].resources['Gone']).toMatchObject({ physicalId: 'arn:gone' });
      expect(child[2].resources['Gone']!['deletionPolicy']).toBeUndefined();
      const childRead = mockReadDeployedTemplate.mock.calls.findIndex((c) => c[1] === childArn);
      expect(mockReadDeployedTemplate.mock.invocationCallOrder[childRead]!).toBeLessThan(
        mockPrepareRetirement.mock.invocationCallOrder[0]!
      );
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it("records no dependency of a nested child's removed resource on a template row that failed (#7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-failed-dep-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(childTemplatePath, JSON.stringify({ Resources: { Q: { Type: 'AWS::SQS::Queue' } } }));
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo('P', template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } })),
            nestedTemplates: { Child: childTemplatePath },
          },
        ],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => {
          if (input.logicalId === 'Q') throw new Error('AccessDenied');
          return { physicalId: input.knownPhysicalId ?? 'none', attributes: {} };
        }),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([
                ['Q', 'q'],
                ['Gone', 'arn:gone'],
              ]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                Q: { Type: 'AWS::SQS::Queue' },
                Gone: { Type: 'AWS::SNS::Topic', DependsOn: ['Q'] },
              },
            }
          : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
      );

      await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
        /were not imported: \w+ in P~Child\./
      );

      const child = (
        mockSaveState.mock.calls as unknown as [string, string, { resources: Record<string, Record<string, unknown>> }][]
      ).find((c) => c[0] === 'P~Child')!;
      expect(child[2].resources['Gone']).toMatchObject({ dependencies: [] });
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  describe("a removed resource named from a NoEcho attribute whose import fails (#7422)", () => {
    const SECRET_NAME = 'hunter2-literal-name';
    const goneArn = `arn:aws:sns:us-east-1:123:${SECRET_NAME}`;
    const cr = { Type: 'Custom::Maker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123:function:f' } };
    const deployedRows = {
      Cr: cr,
      Gone: { Type: 'AWS::SNS::Topic', Properties: { TopicName: { 'Fn::GetAtt': ['Cr', 'Name'] } } },
    };
    const failGone = (): void => {
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => {
          if (input.logicalId === 'Gone') throw new Error(`Topic ${SECRET_NAME} not found (${goneArn})`);
          return { physicalId: input.knownPhysicalId ?? 'none', attributes: {} };
        }),
      });
    };
    const printed = (): string =>
      [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((c) => c.map(String).join(' ')).join('\n');

    it('prints the root row masked', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('P', template({ Cr: cr }))] });
      failGone();
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([
          ['Cr', 'cr'],
          ['Gone', goneArn],
        ]),
        nested: new Map(),
      });
      mockReadDeployedTemplate.mockResolvedValue({ Resources: deployedRows });

      await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(printed()).toContain('Failed to import Gone');
      expect(printed()).not.toContain(SECRET_NAME);
    });

    it("prints a nested child's row masked", async () => {
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-7422-nested-'));
      try {
        const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(childTemplatePath, JSON.stringify({ Resources: { Cr: cr } }));
        mockSynthesize.mockResolvedValue({
          stacks: [
            {
              ...stackInfo('P', template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } })),
              nestedTemplates: { Child: childTemplatePath },
            },
          ],
        });
        failGone();
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([
                  ['Cr', 'cr'],
                  ['Gone', goneArn],
                ]),
                nested: new Map(),
              },
            ],
          ]),
        });
        mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
          args[1] === childArn
            ? { Resources: deployedRows }
            : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
        );

        await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(printed()).toContain('Failed to import Gone');
        expect(printed()).not.toContain(SECRET_NAME);
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });
  });

  it("records a nested child's RENAMED resource once, under the new id (#7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-renamed-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ Resources: { NewQ: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } } })
      );
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo('P', template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } })),
            nestedTemplates: { Child: childTemplatePath },
          },
        ],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
          physicalId: input.knownPhysicalId ?? 'https://sqs/q',
          attributes: {},
        })),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            { stackName: childArn, physicalId: childArn, resources: new Map([['OldQ', 'https://sqs/q']]), nested: new Map() },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? { Resources: { OldQ: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q' } } } }
          : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
      );

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const child = (mockSaveState.mock.calls as unknown as [string, string, { resources: Record<string, unknown> }][]).find(
        (c) => c[0] === 'P~Child'
      )!;
      expect(Object.keys(child[2].resources)).toEqual(['NewQ']);
      expect(mockDeleteRetiredStack).toHaveBeenCalledWith('P', expect.anything(), 0);
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it("keeps a nested child's kept resource on its SYNTHESIZED properties when the removed one it referenced failed to import (#7402)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-failed-ref-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ Resources: { Sub: { Type: 'AWS::SNS::Subscription', Properties: { Protocol: 'sqs', TopicArn: 'arn:new' } } } })
      );
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo('P', template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} } })),
            nestedTemplates: { Child: childTemplatePath },
          },
        ],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => {
          if (input.logicalId === 'OldTopic') throw new Error('AccessDenied');
          return { physicalId: input.knownPhysicalId ?? 'none', attributes: {} };
        }),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([
                ['Sub', 'sub-phys'],
                ['OldTopic', 'arn:old'],
              ]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? {
              Resources: {
                Sub: { Type: 'AWS::SNS::Subscription', Properties: { Protocol: 'sqs', TopicArn: { Ref: 'OldTopic' } } },
                OldTopic: { Type: 'AWS::SNS::Topic' },
              },
            }
          : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
      );

      await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const child = (
        mockSaveState.mock.calls as unknown as [string, string, { resources: Record<string, Record<string, unknown>> }][]
      ).find((c) => c[0] === 'P~Child')!;
      expect(Object.keys(child[2].resources)).toEqual(['Sub']);
      expect(child[2].resources['Sub']).toMatchObject({ properties: { Protocol: 'sqs', TopicArn: 'arn:new' }, dependencies: [] });
      expect(mockDeleteRetiredStack).toHaveBeenCalledWith('P', expect.anything(), 1);
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  describe('a resource the code MOVED between the root and a nested stack (#7402)', () => {
    const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
    const brokenArn = 'arn:aws:cloudformation:us-east-1:123:stack/Broken/uuid';
    function setupMove(dir: string, from: 'root' | 'child', brokenSecondChild = false): void {
      const childTemplatePath = join(dir, 'Child.nested.template.json');
      // Stop the walk with a held lock: an unreadable template would stop the run before any
      // write.
      const brokenTemplatePath = join(dir, 'Broken.nested.template.json');
      const bucket = { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'data' } };
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ Resources: from === 'root' ? { NewBucket: bucket } : {} })
      );
      writeFileSync(brokenTemplatePath, JSON.stringify({ Resources: {} }));
      mockAcquireLock.mockImplementation((async (name: string) => name !== 'P~Broken') as never);
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo(
              'P',
              template({
                Child: { Type: 'AWS::CloudFormation::Stack', Properties: {} },
                ...(brokenSecondChild ? { Broken: { Type: 'AWS::CloudFormation::Stack', Properties: {} } } : {}),
                ...(from === 'child' ? { NewBucket: bucket } : {}),
              })
            ),
            nestedTemplates: { Child: childTemplatePath, Broken: brokenTemplatePath },
          },
        ],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
          physicalId: input.knownPhysicalId ?? 'data',
          attributes: {},
        })),
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([
          ['Child', childArn],
          ...(brokenSecondChild ? ([['Broken', brokenArn]] as [string, string][]) : []),
          ...(from === 'root' ? ([['OldBucket', 'data']] as [string, string][]) : []),
        ]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map(from === 'child' ? [['OldBucket', 'data']] : []),
              nested: new Map(),
            },
          ],
          ...(brokenSecondChild
            ? ([
                [
                  'Broken',
                  { stackName: brokenArn, physicalId: brokenArn, resources: new Map(), nested: new Map() },
                ],
              ] as [string, CfnStackResourceTree][])
            : []),
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) => {
        if (args[1] === brokenArn) return { Resources: {} };
        return args[1] === childArn
          ? { Resources: from === 'child' ? { OldBucket: bucket } : {} }
          : {
              Resources: {
                Child: { Type: 'AWS::CloudFormation::Stack' },
                ...(brokenSecondChild ? { Broken: { Type: 'AWS::CloudFormation::Stack' } } : {}),
                ...(from === 'root' ? { OldBucket: bucket } : {}),
              },
            };
      });
      mockGetState.mockImplementation(async (stack: string) => {
        const last = [...mockSaveState.mock.calls].reverse().find((c) => (c as unknown[])[0] === stack);
        return last ? { state: (last as unknown[])[2], etag: '"e1"' } : null;
      });
    }
    const lastSaved = (stack: string): Record<string, unknown> =>
      (
        [...mockSaveState.mock.calls].reverse().find((c) => (c as unknown[])[0] === stack) as unknown as [
          string,
          string,
          { resources: Record<string, unknown> },
        ]
      )[2].resources;

    it('drops the root\'s removal record once the nested stack records the same resource', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-move-root-'));
      try {
        setupMove(dir, 'root');
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(Object.keys(lastSaved('P~Child'))).toEqual(['NewBucket']);
        expect(Object.keys(lastSaved('P'))).toEqual(['Child']);
        const rootSaves = mockSaveState.mock.calls.filter((c) => (c as unknown[])[0] === 'P');
        expect(rootSaves).toHaveLength(2);
        expect((rootSaves[1] as unknown[])[3]).toEqual({ expectedEtag: '"e1"' });
        expect(infoSpy.mock.calls.flat().join('\n')).toContain(
          'OldBucket (AWS::S3::Bucket) in P, which the code removed, is the same AWS resource as NewBucket in P~Child'
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails the run, and never deletes the CloudFormation stack, when the duplicate record cannot be dropped', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-move-fail-'));
      try {
        setupMove(dir, 'root');
        let rootSaves = 0;
        mockSaveState.mockImplementation(async (...args: unknown[]) => {
          if (args[0] === 'P' && ++rootSaves === 2) throw new Error('PreconditionFailed');
          return '"new-etag"';
        });
        await expect(
          runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        const printed = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(printed).toContain('could not be dropped although another stack records the same AWS resource (P OldBucket');
        expect(printed).toContain('CloudFormation stack was NOT deleted');
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('still drops it when a LATER nested stack stops the walk', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-move-broken-'));
      try {
        setupMove(dir, 'root', true);
        await expect(
          runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        expect(Object.keys(lastSaved('P~Child'))).toEqual(['NewBucket']);
        expect(Object.keys(lastSaved('P')).sort()).toEqual(['Broken', 'Child']);
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('never records the nested stack\'s removed row when the root records the same resource', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-move-child-'));
      try {
        setupMove(dir, 'child');
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(Object.keys(lastSaved('P')).sort()).toEqual(['Child', 'NewBucket']);
        expect(Object.keys(lastSaved('P~Child'))).toEqual([]);
        expect(mockSaveState.mock.calls.filter((c) => (c as unknown[])[0] === 'P~Child')).toHaveLength(1);
        expect(infoSpy.mock.calls.flat().join('\n')).toContain(
          'OldBucket (AWS::S3::Bucket) in P~Child, which the code removed, is the same AWS resource as NewBucket in P'
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('a child parameter its parent fills from a secret source (#7449)', () => {
    const SECRET = 'hunter2-literal';
    const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
    const grandArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grand/uuid';
    const goneId = `arn:aws:sns:us-east-1:123:${SECRET}-topic`;
    const ssm = (value: unknown) => ({
      Type: 'AWS::SSM::Parameter',
      Properties: { Name: '/n', Type: 'String', Value: value },
    });
    interface SetupOptions {
      grandchild?: boolean;
      goneFails?: boolean;
      deployedPlain?: boolean;
      rowParameters?: unknown;
      synthDropsFed?: boolean;
      childRowOff?: boolean;
      childOffReadsParameter?: boolean;
    }
    function setup(dir: string, rowValue: unknown, options: SetupOptions = {}): void {
      const { grandchild = false, goneFails = false, deployedPlain = false } = options;
      const leafSynth = options.synthDropsFed
        ? { Resources: { Sink: ssm('static') } }
        : {
            Parameters: { Fed: { Type: 'String', Default: 'bound-default' } },
            Resources: { Sink: ssm({ Ref: 'Fed' }), Both: ssm({ 'Fn::Sub': 'x-${Fed}' }) },
          };
      const leafDeployed = {
        Parameters: { Fed: { Type: 'String', Default: 'bound-default' } },
        Resources: {
          Sink: ssm(SECRET),
          Both: ssm({ 'Fn::Sub': 'x-${Fed}' }),
          Gone: {
            Type: 'AWS::SNS::Topic',
            Properties: {
              TopicName: { 'Fn::Sub': '${Fed}-topic' },
              ...(!goneFails && { Extra: { Ref: 'Missing' } }),
            },
          },
        },
      };
      const nestedRow = (parameters: unknown) => ({
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'u', Parameters: parameters },
      });
      const grandTemplatePath = join(dir, 'Grand.nested.template.json');
      const childWith = (fed: unknown) => ({
        Parameters: {
          Fed: { Type: 'String' },
          ...(options.childOffReadsParameter && { Stage: { Type: 'String', Default: 'prod' } }),
        },
        Conditions: {
          Off: options.childOffReadsParameter
            ? { 'Fn::Equals': [{ Ref: 'Stage' }, 'dev'] }
            : { 'Fn::Equals': ['a', 'b'] },
        },
        Resources: {
          Grand: {
            ...nestedRow({ Fed: fed }),
            Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
          },
        },
      });
      const childSynth = grandchild
        ? childWith(options.childRowOff ? { 'Fn::If': ['Off', { Ref: 'Fed' }, 'plain'] } : { Ref: 'Fed' })
        : leafSynth;
      const childDeployed = childWith(deployedPlain ? 'plain-value' : { Ref: 'Fed' });
      const childTemplatePath = join(dir, 'Child.nested.template.json');
      writeFileSync(childTemplatePath, JSON.stringify(childSynth));
      if (grandchild) writeFileSync(grandTemplatePath, JSON.stringify(leafSynth));
      const parentWith = (parameters: unknown) =>
        ({
          ...template({
            Child: nestedRow(parameters),
            Cr: { Type: 'Custom::Maker', Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123:function:f' } },
          }),
          Parameters: { Pw: { Type: 'String', NoEcho: true, Default: 'root-default' } },
          Conditions: {
            C: { 'Fn::Equals': ['a', 'a'] },
            Off: { 'Fn::Equals': ['a', 'b'] },
          },
        }) as CloudFormationTemplate;
      const parentTemplate = parentWith(options.rowParameters ?? { Fed: rowValue });
      const parentDeployed = deployedPlain ? parentWith({ Fed: 'plain-value' }) : parentTemplate;
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', parentTemplate), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { knownPhysicalId?: string }) => {
          if (input.knownPhysicalId === goneId) throw new Error(`no topic ${goneId}`);
          return { physicalId: input.knownPhysicalId ?? '/n', attributes: {} };
        }),
      });
      const leafNode = (arn: string) => ({
        stackName: arn,
        physicalId: arn,
        resources: new Map([
          ['Sink', '/n'],
          ['Both', '/n'],
          ['Gone', goneId],
        ]),
        nested: new Map(),
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([
          ['Child', childArn],
          ['Cr', 'cr-id'],
        ]),
        nested: new Map([
          [
            'Child',
            grandchild
              ? {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Grand', grandArn]]),
                  nested: new Map([['Grand', leafNode(grandArn)]]),
                }
              : leafNode(childArn),
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) => {
        if (args[1] === (grandchild ? grandArn : childArn)) return leafDeployed;
        if (args[1] === childArn) return childDeployed;
        return parentDeployed;
      });
      mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });
    }
    const lastSaved = (stack: string): Record<string, Record<string, unknown>> =>
      (
        [...mockSaveState.mock.calls].reverse().find((c) => (c as unknown[])[0] === stack) as unknown as [
          string,
          string,
          { resources: Record<string, Record<string, unknown>> },
        ]
      )[2].resources;
    const printed = (): string =>
      [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .map((c) => c.map(String).join(' '))
        .join('\n');

    it.each([
      ['a NoEcho parameter', { Ref: 'Pw' }, true],
      ['a NoEcho parameter inside Fn::Sub', { 'Fn::Sub': 'p-${Pw}' }, true],
      ['a NoEcho parameter on one Fn::If branch', { 'Fn::If': ['C', { Ref: 'Pw' }, 'plain'] }, true],
      ['a NoEcho parameter on the Fn::If branch the condition drops', { 'Fn::If': ['Off', { Ref: 'Pw' }, 'plain'] }, false],
      ['a dynamic reference', '{{resolve:secretsmanager:db:SecretString:password}}', false],
      ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, false],
    ])('treats the child parameter as NoEcho when the row passes %s', async (_label, rowValue, positioned) => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-'));
      try {
        setup(dir, rowValue);
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const child = lastSaved('P~Child');
        expect(JSON.stringify(child)).not.toContain(SECRET);
        expect(child['Sink']!['properties']).toEqual({
          Name: '/n',
          Type: 'String',
          Value: positioned ? '***' : 'bound-default',
        });
        expect(printed()).toContain('the synthesized properties read a NoEcho value at Value');
        expect(printed()).not.toContain(SECRET);
        expect(printed()).toContain('Gone');
        expect(child['Both']!['properties']).toEqual({
          Name: '/n',
          Type: 'String',
          Value: positioned ? '***' : 'x-bound-default',
        });
        expect(child['Both']!['noEchoLeaves']).toEqual(positioned ? [['Value']] : []);
        expect(lastSaved('P')['Child']!['attributes'] ?? {}).toEqual({});
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps the overlay refused, and the failed import\'s text masked, when an adoptable removed row fails to import', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-fails-'));
      try {
        setup(dir, { Ref: 'Pw' }, { goneFails: true });
        await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const child = lastSaved('P~Child');
        expect(JSON.stringify(child)).not.toContain(SECRET);
        expect(child['Sink']!['properties']).toEqual({ Name: '/n', Type: 'String', Value: '***' });
        expect(printed()).toContain('Gone');
        expect(printed()).not.toContain(SECRET);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('treats it as NoEcho when only the code passes the secret, the deployed parent rows a plain value', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-synth-only-'));
      try {
        setup(dir, { Ref: 'Pw' }, { deployedPlain: true });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const child = lastSaved('P~Child');
        expect(JSON.stringify(child)).not.toContain(SECRET);
        expect(printed()).not.toContain(SECRET);
        expect(child['Both']!['noEchoLeaves']).toEqual([['Value']]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("masks a removed row's id named from a parameter only the deployed child declares, the row's Parameters built by an intrinsic", async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-intrinsic-'));
      try {
        setup(dir, undefined, {
          synthDropsFed: true,
          rowParameters: { 'Fn::If': ['C', { Fed: { Ref: 'Pw' } }, { Fed: 'x' }] },
        });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(printed()).toContain('Gone');
        expect(printed()).not.toContain(SECRET);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([false, true])('carries the parent-fed parameter to a grandchild (deployed rows plain: %s)', async (deployedPlain) => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-grand-'));
      try {
        setup(dir, { Ref: 'Pw' }, { grandchild: true, deployedPlain });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const grand = lastSaved('P~Child~Grand');
        expect(JSON.stringify(grand)).not.toContain(SECRET);
        expect(printed()).not.toContain(SECRET);
        expect(grand['Both']!['noEchoLeaves']).toEqual([['Value']]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("positions a grandchild's parameter by the child's condition verdict", async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-grand-off-'));
      try {
        setup(dir, { Ref: 'Pw' }, { grandchild: true, childRowOff: true });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const grand = lastSaved('P~Child~Grand');
        expect(JSON.stringify(grand)).not.toContain(SECRET);
        expect(printed()).not.toContain(SECRET);
        expect(grand['Both']!['noEchoLeaves']).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("positions a grandchild's parameter on both branches when the child's condition reads a parameter the parent passes", async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-grand-param-'));
      try {
        setup(dir, { Ref: 'Pw' }, { grandchild: true, childRowOff: true, childOffReadsParameter: true });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(lastSaved('P~Child~Grand')['Both']!['noEchoLeaves']).toEqual([['Value']]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('records a child parameter the parent fills with a plain value as before', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-plain-'));
      try {
        setup(dir, 'plain-value');
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const child = lastSaved('P~Child');
        expect(child['Sink']!['properties']).toEqual({ Name: '/n', Type: 'String', Value: SECRET });
        expect(child['Both']!['properties']).toEqual({ Name: '/n', Type: 'String', Value: 'x-bound-default' });
        expect(child['Both']!['noEchoLeaves']).toEqual([]);
        expect(printed()).toContain(SECRET);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("refuses a nested child whose deployed template cannot be read, before its save and the DeleteStack (#6840)", async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-deployed-fail-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            ChildPolicy: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: 'p', Description: 'synth' },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'synth-url' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'p', attributes: {} })),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([['ChildPolicy', 'p']]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) => {
        if (args[1] === childArn) throw new Error(`child read failed. ${String(args[2])}`);
        return { Resources: {} };
      });
      mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });

      await expect(
        runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();

      const printed = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(printed).toContain(
        'child read failed. cdkd state was not written and the CloudFormation stack was not changed.'
      );
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
      expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it('leaves state untouched by the rewrite for nested-stack children (#1652)', async () => {
    const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
    const cdkBucket = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const cdkdBucket = 'cdkd-assets-111111111111-us-east-1';
    const map = buildAssetRedirectMap(
      {
        version: '38.0.0',
        files: {
          aaaa1111: {
            displayName: 'Code',
            source: { path: 'asset.aaaa1111', packaging: 'zip' },
            destinations: { d1: { bucketName: cdkBucket, objectKey: 'k.zip' } },
          },
        },
        dockerImages: {},
      },
      {
        assetBucket: cdkdBucket,
        containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
        assetSupportVersion: 1,
        createdAt: '2026-07-15T00:00:00.000Z',
      },
      '111111111111',
      'us-east-1'
    );
    mockCreateAssetRedirectResolver.mockReturnValueOnce(async () => map);

    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-asset-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            ChildPolicy: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: 'p', PolicyDocument: {}, DataUrl: `s3://${cdkBucket}/k.zip` },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      // The mock declares its parameter so `mock.calls[0][0]` type-checks.
      const childProviderImport = vi.fn(
        async (_input: { logicalId: string; properties: Record<string, unknown> }) => ({
          physicalId: 'p',
          attributes: {},
        })
      );
      mockGetProvider.mockReturnValue({ import: childProviderImport });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([['ChildPolicy', 'p']]),
              nested: new Map(),
            },
          ],
        ]),
      });

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const childSave = mockSaveState.mock.calls.find(
        (c) => (c as unknown[])[0] === 'P~Child'
      ) as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(childSave).toBeDefined();
      expect(childSave[2].resources['ChildPolicy']!.properties['DataUrl']).toBe(
        `s3://${cdkBucket}/k.zip`
      );

      const childImportCall = childProviderImport.mock.calls.find(
        (c) => c[0].logicalId === 'ChildPolicy'
      );
      expect(childImportCall).toBeDefined();
      expect(childImportCall![0].properties['DataUrl']).toBe(`s3://${cdkdBucket}/k.zip`);

      const childNotice = infoSpy.mock.calls.find(
        (c) =>
          String(c[0]).includes('nested stack') &&
          String(c[0]).includes('recorded in state at their pre-rewrite')
      );
      expect(childNotice).toBeDefined();
      expect(String(childNotice![0])).toContain('P~Child');
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it('records a nested-stack row sdk and a nested child read through Cloud Control cc-api (go-to-k/cdkd#4706)', async () => {
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-layer-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            Target: { Type: 'AWS::ApplicationAutoScaling::ScalableTarget', Properties: { MaxCapacity: 1, MinCapacity: 0, ResourceId: 'table/t', ScalableDimension: 'dynamodb:table:WriteCapacityUnits', ServiceNamespace: 'dynamodb' } },
            Bucket: {
              Type: 'AWS::S3::Bucket',
              Properties: {
                AccessControl: { 'Fn::If': ['Off', { Ref: 'AWS::NoValue' }, 'Private'] },
              },
            },
          },
          Conditions: { Off: { 'Fn::Equals': ['a', 'a'] } },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      const providerFor = (t: string) => ({
        import: vi.fn(async () => ({ physicalId: `${t}-id`, attributes: {} })),
      });
      const isCcOnly = (t: string) => t === 'AWS::ApplicationAutoScaling::ScalableTarget';
      mockGetProvider.mockImplementation(providerFor);
      mockGetProviderFor.mockImplementation(({ resourceType }: { resourceType: string }) => ({
        provider: providerFor(resourceType),
        provisionedBy: isCcOnly(resourceType) ? 'cc-api' : 'sdk',
      }));
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([
                ['Target', 'table/t|dynamodb:table:ReadCapacityUnits|dynamodb'],
                ['Bucket', 'b'],
              ]),
              nested: new Map(),
            },
          ],
        ]),
      });

      const childRecord = { physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: { Was: 'x' }, attributes: {}, dependencies: [], provisionedBy: 'cc-api' };
      mockGetState.mockImplementation(async (name: string) =>
        name === 'P~Child'
          ? { state: { version: 2, stackName: 'P~Child', region: 'us-east-1', resources: { Bucket: childRecord }, outputs: {}, lastModified: 0 }, etag: '"e"' }
          : null
      );

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(mockGetProviderFor).toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: 'AWS::S3::Bucket', previousProperties: { Was: 'x' }, provisionedBy: 'cc-api' })
      );
      type Saved = [string, string, { resources: Record<string, { provisionedBy?: string }> }];
      const saved = (name: string) =>
        (mockSaveState.mock.calls as unknown as Saved[]).find((c) => c[0] === name)?.[2];
      expect(saved('P')?.resources['Child']?.provisionedBy).toBe('sdk');
      expect(saved('P~Child')?.resources['Target']?.provisionedBy).toBe('cc-api');
      expect(saved('P~Child')?.resources['Bucket']?.provisionedBy).toBe('sdk');
      expect(mockGetProviderFor).toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: 'AWS::S3::Bucket', properties: {} })
      );
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it('rewrites a legacy sdk record to cc-api on a selective --force re-import by its recorded id (go-to-k/cdkd#4706)', async () => {
    const targetId = 'table/t|dynamodb:table:ReadCapacityUnits|dynamodb';
    const tmpl = template({
      Target: {
        Type: 'AWS::ApplicationAutoScaling::ScalableTarget',
        Properties: { MaxCapacity: 1, MinCapacity: 0, ResourceId: 'table/t', ScalableDimension: 'dynamodb:table:WriteCapacityUnits', ServiceNamespace: 'dynamodb' },
        Metadata: { 'aws:cdk:path': 'S/Target' },
      },
      MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 2,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          Target: {
            physicalId: targetId,
            resourceType: 'AWS::ApplicationAutoScaling::ScalableTarget',
            properties: {},
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
          MyBucket: {
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
        },
        outputs: {},
        lastModified: 0,
      },
      etag: '"existing-etag"',
    });
    mockHasProvider.mockReturnValue(true);
    const ccProvider = { import: vi.fn(async () => ({ physicalId: targetId, attributes: {} })) };
    mockGetProvider.mockReturnValue(ccProvider);
    mockGetProviderFor.mockImplementation(() => ({ provider: ccProvider, provisionedBy: 'cc-api' }));

    await runImport(['import', '--app', 'x', '--resource', `Target=${targetId}`, '--force', '--yes']);

    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { provisionedBy?: string; physicalId: string }> },
    ];
    expect(state.resources['Target']).toMatchObject({ physicalId: targetId, provisionedBy: 'cc-api' });
    expect(state.resources['MyBucket']).toMatchObject({ physicalId: 'b', provisionedBy: 'sdk' });
    expect(ccProvider.import).toHaveBeenCalledTimes(1);
  });

  it('routes each row by its template as a deploy resolves it: decided conditions and the existing record (go-to-k/cdkd#8468)', async () => {
    const tmpl: CloudFormationTemplate = {
      ...template({
        Stream: {
          Type: 'AWS::KinesisFirehose::DeliveryStream',
          Properties: {
            DeliveryStreamName: 's',
            SnowflakeDestinationConfiguration: {
              'Fn::If': ['Off', { Ref: 'AWS::NoValue' }, { AccountUrl: 'u' }],
            },
          },
          Metadata: { 'aws:cdk:path': 'S/Stream' },
        },
      }),
      Conditions: { Off: { 'Fn::Equals': ['a', 'a'] } },
    };
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    const prior = { DeliveryStreamName: 's', Prior: 'recorded' };
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 2,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          Stream: {
            physicalId: 's',
            resourceType: 'AWS::KinesisFirehose::DeliveryStream',
            properties: prior,
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
        },
        outputs: {},
        lastModified: 0,
      },
      etag: '"existing-etag"',
    });
    mockHasProvider.mockReturnValue(true);
    const sdkProvider = { import: vi.fn(async () => ({ physicalId: 's', attributes: {} })) };
    mockGetProvider.mockReturnValue(sdkProvider);
    mockGetProviderFor.mockImplementation(() => ({ provider: sdkProvider, provisionedBy: 'sdk' }));

    await runImport(['import', '--app', 'x', '--resource', 'Stream=s', '--force', '--yes']);

    expect(mockGetProviderFor).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'AWS::KinesisFirehose::DeliveryStream',
        properties: { DeliveryStreamName: 's' },
        previousProperties: prior,
        provisionedBy: 'sdk',
      })
    );
  });

  const dbRow = (physicalId: string) => ({
    physicalId,
    resourceType: 'AWS::RDS::DBInstance',
    properties: { DBInstanceIdentifier: 'MyDb' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  const listed = (physicalId: string) => [{ logicalId: 'Old', orphanedAt: 1, supersededAt: 1, state: dbRow(physicalId) }];
  it.each([
    ['as AWS stores it', 'mydb', {}],
    ['as its own record spells it', 'MyDb', { resources: { Db: dbRow('MyDb') } }],
    ['as the record of a renamed construct spells it', 'MyDb', { resources: { Old: dbRow('MyDb') } }],
    ['as a superseded copy spells it', 'MyDb', { supersededResources: listed('MyDb') }],
    ['as an orphan record spells it', 'MyDb', { orphans: listed('MyDb') }],
    [
      'as AWS stores it beside a record of another type',
      'mydb',
      { resources: { Old: { ...dbRow('MyDb'), resourceType: 'AWS::RDS::DBCluster' } } },
    ],
  ])('records a database name %s, in its row and in a Ref to it (#9987)', async (_, recorded, held) => {
    const tmpl = template({
      Alarm: { Type: 'AWS::CloudWatch::Alarm', Properties: { AlarmName: { Ref: 'Db' } } },
      Db: { Type: 'AWS::RDS::DBInstance', Properties: { DBInstanceIdentifier: 'MyDb' } },
    });
    const prior = {
      state: { version: 19, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 0, ...held },
      etag: '"existing-etag"',
    };
    mockHasProvider.mockReturnValue(true);
    const provider = {
      import: vi.fn(async (input: ResourceImportInput) => {
        const physicalId = resolveExplicitPhysicalId(
          input,
          input.resourceType === 'AWS::CloudWatch::Alarm' ? 'AlarmName' : 'DBInstanceIdentifier'
        );
        return physicalId === undefined ? null : { physicalId, attributes: {} };
      }),
    };
    mockGetProvider.mockReturnValue(provider);
    mockGetProviderFor.mockImplementation(() => ({ provider, provisionedBy: 'sdk' }));

    for (const typed of [['--resource', 'Db=MyDb'], ['--resource', 'Db=mydb'], []]) {
      mockSaveState.mockClear();
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockGetState.mockResolvedValue(structuredClone(prior));
      await runImport(['import', '--app', 'x', ...typed, '--auto', '--force', '--yes']);
      const saved = mockSaveState.mock.calls[0]![2] as { resources: Record<string, { physicalId: string }> };
      expect(saved.resources['Db']?.physicalId, String(typed)).toBe(recorded);
      expect(saved.resources['Alarm']?.physicalId, String(typed)).toBe(recorded);
    }
  });

  it('routes with the deploy opt-out under --prefer-sdk-route (go-to-k/cdkd#8468)', async () => {
    mockSynthesize.mockResolvedValue({
      stacks: [stackInfo('S', template({ B: { Type: 'AWS::S3::Bucket', Properties: {} } }))],
    });
    mockHasProvider.mockReturnValue(true);
    const sdkProvider = { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
    mockGetProvider.mockReturnValue(sdkProvider);
    mockGetProviderFor.mockImplementation(() => ({ provider: sdkProvider, provisionedBy: 'sdk' }));

    await runImport([
      'import',
      '--app',
      'x',
      '--yes',
      '--prefer-sdk-route',
      'AWS::S3::Bucket:AccessControl',
    ]);

    expect(mockAllowUnsupportedProperties).toHaveBeenCalledWith(['AWS::S3::Bucket:AccessControl']);
  });

  it('refuses a nested child when its lock is held (child acquireLock resolves false)', async () => {
    const cdkBucket = 'cdk-hnb659fds-assets-111111111111-us-east-1';
    const cdkdBucket = 'cdkd-assets-111111111111-us-east-1';
    const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
    mockCreateAssetRedirectResolver.mockReturnValueOnce(
      async () =>
        buildAssetRedirectMap(
          { version: '38.0.0', files: {}, dockerImages: {} },
          {
            assetBucket: cdkdBucket,
            containerRepo: 'cdkd-container-assets-111111111111-us-east-1',
            assetSupportVersion: 1,
            createdAt: '2026-07-15T00:00:00.000Z',
          },
          '111111111111',
          'us-east-1'
        )
    );
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-lock-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            ChildPolicy: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: 'p', PolicyDocument: {}, DataUrl: `s3://${cdkBucket}/k.zip` },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
      });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'p', attributes: {} })),
      });
      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([['ChildPolicy', 'p']]),
              nested: new Map(),
            },
          ],
        ]),
      });
      mockAcquireLock.mockReset();
      mockAcquireLock.mockResolvedValueOnce(true).mockResolvedValue(false);

      await expect(
        runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();

      const childSave = mockSaveState.mock.calls.find((c) => (c as unknown[])[0] === 'P~Child');
      expect(childSave).toBeUndefined();
      expect(mockReleaseLock).not.toHaveBeenCalledWith('P~Child', expect.anything());
      expect(mockAcquireLock).toHaveBeenCalledWith(
        'P~Child',
        expect.any(String),
        expect.any(String),
        'import'
      );
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(
        /Could not acquire lock for nested stack/
      );
    } finally {
      rmSync(tmpdirPath, { recursive: true, force: true });
    }
  });

  it('rejects when stack name is unknown', async () => {
    const tmpl = template({});
    mockSynthesize.mockResolvedValue({
      stacks: [stackInfo('A', tmpl), stackInfo('B', tmpl)],
    });

    await expect(runImport(['import', 'NonExistent', '--app', 'x'])).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(
      /No stacks matching NonExistent found in assembly\. Available: A, B/
    );
  });

  it('D-7: after writing the record, claims the stack registry marker through the guard (scan once, then claim)', async () => {
    registry.getRegistryMarker.mockClear();
    registry.claimRegistryMarker.mockClear();
    registry.listTopLevelPrefixes.mockClear();
    const tmpl = template({
      MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({ import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })) });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    expect(registry.getRegistryMarker).toHaveBeenCalledWith('S', expect.any(String));
    expect(registry.listTopLevelPrefixes).toHaveBeenCalledTimes(1);
    expect(registry.claimRegistryMarker).toHaveBeenCalledTimes(1);
    expect(registry.claimRegistryMarker.mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockSaveState.mock.invocationCallOrder[0]!
    );
  });

  it('reports import outcomes per resource and writes state', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
      MyFn: {
        Type: 'AWS::Lambda::Function',
        Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
        Metadata: { 'aws:cdk:path': 'S/MyFn' },
      },
      Untouched: {
        Type: 'AWS::Foo::Bar',
        Properties: {},
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });

    mockHasProvider.mockImplementation((t: string) => t !== 'AWS::Foo::Bar');
    mockGetProvider.mockImplementation((t: string) => {
      if (t === 'AWS::S3::Bucket') {
        return { import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })) };
      }
      if (t === 'AWS::Lambda::Function') {
        return { import: vi.fn(async () => null) };
      }
      return {};
    });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [string, string, { resources: Record<string, unknown> }];
    expect(Object.keys(state.resources)).toEqual(['MyBucket']);

    const summaryCall = infoSpy.mock.calls.find((c) => String(c[0]).startsWith('Summary:'));
    expect(String(summaryCall?.[0])).toMatch(/1 imported, 1 not found, 1 unsupported/);
  });

  describe('the stack instance id (state schema v13, go-to-k/cdkd#5064)', () => {
    const ID = '00000000-0000-4000-8000-000000000000';
    const OTHER_ID = '7c6b5a49-3827-4615-9a0b-1c2d3e4f5a6b';
    const bucketTemplate = () =>
      template({
        MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
      });
    const existing = (stackInstanceId?: string) => ({
      state: {
        version: 12,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          MyBucket: {
            physicalId: 'my-bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        ...(stackInstanceId !== undefined && { stackInstanceId }),
        lastModified: 0,
      },
      etag: '"existing-etag"',
    });
    const savedRoot = () =>
      (mockSaveState.mock.calls[0] as unknown as [string, string, { stackInstanceId?: string }])[2];

    beforeEach(() => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', bucketTemplate())] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })),
      });
    });

    it('an import CREATING the record takes the id for its first write, writing nothing ahead', async () => {
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockStackInstanceIdForFirstWrite).toHaveBeenCalledTimes(1);
      expect(mockStackInstanceIdForFirstWrite).toHaveBeenCalledWith('S', 'us-east-1', {
        writeAhead: false,
      });
      expect(savedRoot().stackInstanceId).toBe(ID);
    });

    it('a re-import over a record with an id keeps it and asks for none', async () => {
      mockGetState.mockResolvedValueOnce(existing(OTHER_ID));
      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=my-bucket-name', '--force', '--yes']);
      expect(mockStackInstanceIdForFirstWrite).not.toHaveBeenCalled();
      expect(savedRoot().stackInstanceId).toBe(OTHER_ID);
    });

    it('a re-import over a LEGACY record keeps it legacy', async () => {
      mockGetState.mockResolvedValueOnce(existing());
      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=my-bucket-name', '--force', '--yes']);
      expect(mockStackInstanceIdForFirstWrite).not.toHaveBeenCalled();
      expect(Object.hasOwn(savedRoot(), 'stackInstanceId')).toBe(false);
    });

    it('a failed id read stops the import before the journal mark and the save', async () => {
      mockStackInstanceIdForFirstWrite.mockRejectedValueOnce(new Error('sibling read denied'));
      await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow();
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/sibling read denied/);
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockMarkRollbackJournalImported).not.toHaveBeenCalled();
    });

    it('a nested child takes its own id when it has no record, and keeps the one its record holds', async () => {
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-instance-id-'));
      try {
        const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(
          childTemplatePath,
          JSON.stringify({ Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } } })
        );
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
        });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['Bucket', 'b']]),
                nested: new Map(),
              },
            ],
          ]),
        });
        type Saved = [string, string, { stackInstanceId?: string }];
        const saved = (name: string) =>
          (mockSaveState.mock.calls as unknown as Saved[]).find((c) => c[0] === name)?.[2];
        const CHILD_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
        // Distinct ids per stack, so a child taking its parent's id cannot pass.
        mockStackInstanceIdForFirstWrite.mockImplementation(async (name: unknown) =>
          name === 'P~Child' ? CHILD_ID : ID
        );

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(mockStackInstanceIdForFirstWrite).toHaveBeenCalledWith('P~Child', 'us-east-1', {
          writeAhead: false,
        });
        expect(saved('P')?.stackInstanceId).toBe(ID);
        expect(saved('P~Child')?.stackInstanceId).toBe(CHILD_ID);

        mockSaveState.mockClear();
        mockStackInstanceIdForFirstWrite.mockClear();
        const retiredNameGenerations = { Gone: 3 };
        const supersededResources = [
          {
            logicalId: 'Bucket',
            supersededAt: 1,
            state: { physicalId: 'old-b', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {} },
          },
        ];
        const heldCopy = {
          physicalId: 'held-b',
          resourceType: 'AWS::S3::Bucket',
          properties: {},
          attributes: {},
        };
        mockGetState.mockImplementation(async (name: string) =>
          name === 'P~Child'
            ? {
                state: {
                  version: 13,
                  stackName: 'P~Child',
                  resources: {
                    Held: heldCopy,
                    Bucket: {
                      physicalId: 'b',
                      resourceType: 'AWS::S3::Bucket',
                      properties: { Dropped: '{{resolve:secretsmanager:db:SecretString:password}}' },
                      attributes: {},
                    },
                  },
                  outputs: {},
                  stackInstanceId: OTHER_ID,
                  retiredNameGenerations,
                  supersededResources: [
                    ...supersededResources,
                    { logicalId: 'Held', supersededAt: 1, state: heldCopy },
                  ],
                  lastModified: 0,
                },
                etag: '"c"',
              }
            : null
        );
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(mockStackInstanceIdForFirstWrite).not.toHaveBeenCalledWith(
          'P~Child',
          expect.anything(),
          expect.anything()
        );
        expect(saved('P~Child')?.stackInstanceId).toBe(OTHER_ID);
        expect(saved('P~Child')).toMatchObject({
          retiredNameGenerations,
          supersededResources,
          resources: { Bucket: { observedMaskedLeaves: [['Dropped']] } },
        });

        const childRecord = (extra: Record<string, unknown>) => ({
          state: { version: 12, stackName: 'P~Child', resources: {}, outputs: {}, lastModified: 0, ...extra },
          etag: '"c"',
        });
        mockSaveState.mockClear();
        mockStackInstanceIdForFirstWrite.mockClear();
        mockGetState.mockImplementation(async (name: string) =>
          name === 'P~Child' ? childRecord({}) : null
        );
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(mockStackInstanceIdForFirstWrite).not.toHaveBeenCalledWith(
          'P~Child',
          expect.anything(),
          expect.anything()
        );
        expect(Object.hasOwn(saved('P~Child') ?? {}, 'stackInstanceId')).toBe(false);
        expect(saved('P~Child')).toBeDefined();

        mockSaveState.mockClear();
        mockGetState.mockImplementation(async (name: string) =>
          name === 'P~Child' ? childRecord({ stackInstanceId: 'damaged' }) : null
        );
        errorSpy.mockClear();
        await expect(
          runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/not a well-formed id/);
        expect(saved('P~Child')).toBeUndefined();
      } finally {
        mockStackInstanceIdForFirstWrite.mockReset().mockResolvedValue(ID);
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });
  });

  it('adopts an ELBv2 load balancer by its UNPREFIXED template Name, and reports a failed lookup as failed (go-to-k/cdkd#3937)', async () => {
    const lbArn = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/net/my-lb/0123456789abcdef';
    const tmpl = template({
      Lb: {
        Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        Properties: { Name: 'my_lb' },
        Metadata: { 'aws:cdk:path': 'S/Lb' },
      },
      Tg: {
        Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
        Properties: { Name: 'my-tg' },
        Metadata: { 'aws:cdk:path': 'S/Tg' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const provider = new ELBv2Provider();
    mockGetProvider.mockReturnValue(provider);
    elbv2Send.mockReset();
    elbv2Send.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'DescribeLoadBalancersCommand') {
        return { LoadBalancers: [{ LoadBalancerArn: lbArn, LoadBalancerName: 'my-lb' }] };
      }
      if (command.constructor.name === 'DescribeTargetGroupsCommand') {
        throw Object.assign(new Error('User is not authorized to perform DescribeTargetGroups'), {
          name: 'AccessDenied',
        });
      }
      return {};
    });

    await runPartialImport(['import', '--app', 'x', '--yes']);

    const lookups = elbv2Send.mock.calls
      .map(([c]) => c as { constructor: { name: string }; input: Record<string, unknown> })
      .filter((c) => c.input['Names'] !== undefined);
    expect(lookups.map((c) => [c.constructor.name, c.input['Names']])).toEqual(
      expect.arrayContaining([
        ['DescribeLoadBalancersCommand', ['my-lb']],
        ['DescribeTargetGroupsCommand', ['my-tg']],
      ])
    );
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { physicalId: string }> },
    ];
    expect(state.resources['Lb']?.physicalId).toBe(lbArn);
    expect(state.resources).not.toHaveProperty('Tg');
    const summaryCall = infoSpy.mock.calls.find((c) => String(c[0]).startsWith('Summary:'));
    expect(String(summaryCall?.[0])).toMatch(/1 imported, 0 not found, .* 1 failed/);
    const failed = errorSpy.mock.calls.map((c) => String(c[0])).find((l) => l.startsWith('Failed to import Tg'));
    expect(failed).toContain('not authorized');
  });

  it('records the layer that imported each resource: cc-api for a Cloud Control read, sdk otherwise (go-to-k/cdkd#4706)', async () => {
    const tmpl = template({
      MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
      Target: {
        Type: 'AWS::ApplicationAutoScaling::ScalableTarget',
        Properties: { MaxCapacity: 1, MinCapacity: 0, ResourceId: 'table/t', ScalableDimension: 'dynamodb:table:WriteCapacityUnits', ServiceNamespace: 'dynamodb' },
        Metadata: { 'aws:cdk:path': 'S/Target' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const sdkProvider = { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
    const ccProvider = {
      import: vi.fn(async () => ({
        physicalId: 'table/t|dynamodb:table:ReadCapacityUnits|dynamodb',
        attributes: {},
      })),
    };
    const isCcOnly = (resourceType: string) =>
      resourceType === 'AWS::ApplicationAutoScaling::ScalableTarget';
    mockGetProvider.mockImplementation((resourceType: string) =>
      isCcOnly(resourceType) ? ccProvider : sdkProvider
    );
    mockGetProviderFor.mockImplementation(({ resourceType }: { resourceType: string }) =>
      isCcOnly(resourceType)
        ? { provider: ccProvider, provisionedBy: 'cc-api' }
        : { provider: sdkProvider, provisionedBy: 'sdk' }
    );

    await runImport(['import', '--app', 'x', '--yes']);

    expect(ccProvider.import).toHaveBeenCalledTimes(1);
    expect(sdkProvider.import).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { provisionedBy?: string }> },
    ];
    expect(state.resources['Target']?.provisionedBy).toBe('cc-api');
    expect(state.resources['MyBucket']?.provisionedBy).toBe('sdk');
  });

  it('populates observedProperties for each imported resource by calling provider.readCurrentState', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
      MyFn: {
        Type: 'AWS::Lambda::Function',
        Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
        Metadata: { 'aws:cdk:path': 'S/MyFn' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });

    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation((t: string) => {
      if (t === 'AWS::S3::Bucket') {
        return {
          import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })),
          readCurrentState: vi.fn(async () => ({ BucketName: 'my-bucket-name', Tags: [] })),
        };
      }
      if (t === 'AWS::Lambda::Function') {
        return {
          import: vi.fn(async () => ({ physicalId: 'my-fn', attributes: {} })),
        };
      }
      return {};
    });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { observedProperties?: Record<string, unknown> }> },
    ];
    expect(state.resources['MyBucket']?.observedProperties).toEqual({
      BucketName: 'my-bucket-name',
      Tags: [],
    });
    expect(state.resources['MyFn']?.observedProperties).toBeUndefined();
  });

  it('does not abort the import when one resource\'s readCurrentState throws', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
      MyFn: {
        Type: 'AWS::Lambda::Function',
        Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
        Metadata: { 'aws:cdk:path': 'S/MyFn' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });

    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockImplementation((t: string) => {
      if (t === 'AWS::S3::Bucket') {
        return {
          import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })),
          readCurrentState: vi.fn(async () => ({ BucketName: 'my-bucket-name' })),
        };
      }
      if (t === 'AWS::Lambda::Function') {
        return {
          import: vi.fn(async () => ({ physicalId: 'my-fn', attributes: {} })),
          readCurrentState: vi.fn(async () => {
            throw new Error('AccessDenied');
          }),
        };
      }
      return {};
    });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [
      string,
      string,
      { resources: Record<string, { observedProperties?: Record<string, unknown> }> },
    ];
    expect(state.resources['MyBucket']?.observedProperties).toEqual({
      BucketName: 'my-bucket-name',
    });
    expect(state.resources['MyFn']?.observedProperties).toBeUndefined();
  });

  describe('a property AWS holds differently from the template (#8212)', () => {
    const queueTemplate = () =>
      template({
        Queue: {
          Type: 'AWS::SQS::Queue',
          Properties: { VisibilityTimeout: 45 },
          Metadata: { 'aws:cdk:path': 'S/Queue' },
        },
      });
    const savedQueue = (): {
      properties: Record<string, unknown>;
      observedProperties?: unknown;
      awsReadRecordedKeys?: string[];
    } =>
      (mockSaveState.mock.calls[0]![2] as { resources: Record<string, never> }).resources['Queue'];
    function setup(): void {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', queueTemplate())] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'q-url', attributes: {} })),
        readCurrentState: vi.fn(async () => ({ VisibilityTimeout: 30 })),
      });
    }

    it.each([
      ['selective --resource', ['--resource', 'Queue=q-url']],
      ['auto', []],
    ])('%s: records AWS value and names the resource', async (_l, flags) => {
      setup();
      await runImport(['import', '--app', 'x', '--yes', ...flags]);
      expect(savedQueue().properties).toEqual({ VisibilityTimeout: 30 });
      expect(savedQueue().observedProperties).toEqual({ VisibilityTimeout: 30 });
      expect(savedQueue().awsReadRecordedKeys).toEqual(['VisibilityTimeout']);
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'Queue (VisibilityTimeout)'
      );
    });

    it('a --force re-import over an existing record reconciles the rebuilt record too', async () => {
      setup();
      mockGetState.mockResolvedValueOnce({
        state: {
          version: 2,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            Queue: {
              physicalId: 'q-url',
              resourceType: 'AWS::SQS::Queue',
              properties: { VisibilityTimeout: 99 },
              attributes: {},
              dependencies: [],
            },
          },
          outputs: {},
          lastModified: 1,
        },
        etag: '"e"',
      });
      await runImport(['import', '--app', 'x', '--yes', '--force', '--resource', 'Queue=q-url']);
      expect(savedQueue().properties).toEqual({ VisibilityTimeout: 30 });
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'Queue (VisibilityTimeout)'
      );
    });

    it.each([
      ['keeps the properties CloudFormation deployed', 50, 50, 50],
      ['keeps an unchanged row (synthesized = deployed)', 45, 45, 45],
      ['reconciles a row CloudFormation never deployed', undefined, 30, 30],
    ])('--migrate-from-cloudformation %s', async (_l, deployed, recorded, baseline) => {
      setup();
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['Queue', 'q-url']]),
        nested: new Map(),
      });
      mockReadDeployedTemplate.mockResolvedValue({
        Resources:
          deployed === undefined
            ? {}
            : { Queue: { Type: 'AWS::SQS::Queue', Properties: { VisibilityTimeout: deployed } } },
      });
      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
      expect(savedQueue().properties).toEqual({ VisibilityTimeout: recorded });
      expect(savedQueue().observedProperties).toEqual({ VisibilityTimeout: baseline });
    });
  });

  describe('observedProperties redaction (issue #2828)', () => {
    const SECRET_PLAINTEXT = 'imported-observed-plaintext';
    const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';

    function savedStateFor(stackName: string):
      | {
          resources: Record<
            string,
            {
              properties: Record<string, unknown>;
              observedProperties?: Record<string, unknown>;
            }
          >;
        }
      | undefined {
      const call = mockSaveState.mock.calls.find((c) => (c as unknown[])[0] === stackName) as
        | unknown[]
        | undefined;
      return call?.[2] as ReturnType<typeof savedStateFor>;
    }

    it('persists the expression, not the decrypted readback, for the ROOT import walk', async () => {
      smSend.mockResolvedValueOnce({
        SecretString: JSON.stringify({ client_secret: SECRET_PLAINTEXT }),
      });

      const tmpl = template({
        Idp: {
          Type: 'AWS::Cognito::UserPoolIdentityProvider',
          Properties: {
            ProviderName: 'oidc',
            ProviderType: 'OIDC',
            UserPoolId: 'us-east-1_pool',
            ProviderDetails: { client_id: 'public-id', client_secret: SECRET_EXPR },
          },
          Metadata: { 'aws:cdk:path': 'S/Idp' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      // `ProviderName` must differ from the template, or persisting `properties` instead of the
      // readback would pass.
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc-DRIFTED-IN-AWS',
          ProviderDetails: { client_id: 'public-id', client_secret: SECRET_PLAINTEXT },
          AttributeMapping: { email: 'email' },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      expect(smSend).toHaveBeenCalled();
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        'Failed to resolve intrinsics in Properties'
      );

      const state = savedStateFor('S');
      expect(state).toBeDefined();
      const observed = state!.resources['Idp']!.observedProperties as Record<string, unknown>;
      expect(observed, 'the observed baseline was captured').toBeDefined();

      const observedDetails = observed['ProviderDetails'] as Record<string, unknown>;
      expect(observedDetails['client_secret']).toBe(SECRET_EXPR);
      expect(observedDetails['client_id'], 'a non-secret sibling is untouched').toBe('public-id');
      expect(observed['ProviderName'], 'a kept create-only difference is in the baseline').toBe(
        'oidc'
      );
      expect(
        observed['AttributeMapping'],
        'an AWS-authored subtree the source does not carry survives'
      ).toEqual({ email: 'email' });

      const properties = state!.resources['Idp']!.properties['ProviderDetails'] as Record<
        string,
        unknown
      >;
      expect(properties['client_secret']).toBe(SECRET_EXPR);

      expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
    });

    it('persists the expression for the NESTED --migrate-from-cloudformation child walk', async () => {
      smSend.mockResolvedValueOnce({
        SecretString: JSON.stringify({ client_secret: SECRET_PLAINTEXT }),
      });

      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-observed-redaction-'));
      try {
        const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(
          childTemplatePath,
          JSON.stringify({
            Resources: {
              ChildIdp: {
                Type: 'AWS::Cognito::UserPoolIdentityProvider',
                Properties: {
                  ProviderName: 'oidc',
                  ProviderType: 'OIDC',
                  UserPoolId: 'us-east-1_pool',
                  ProviderDetails: { client_id: 'public-id', client_secret: SECRET_EXPR },
                },
              },
            },
          })
        );
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
          readCurrentState: vi.fn(async () => ({
            ProviderName: 'oidc-DRIFTED-IN-AWS',
            ProviderDetails: { client_id: 'public-id', client_secret: SECRET_PLAINTEXT },
            AttributeMapping: { email: 'email' },
          })),
        });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['ChildIdp', 'idp-phys']]),
                nested: new Map(),
              },
            ],
          ]),
        });

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(smSend).toHaveBeenCalled();
        expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
          'Failed to resolve intrinsics in Properties'
        );

        const childState = savedStateFor('P~Child');
        expect(childState, 'the child state record was written').toBeDefined();
        const observed = childState!.resources['ChildIdp']!.observedProperties as Record<
          string,
          unknown
        >;
        expect(observed, 'the child observed baseline was captured').toBeDefined();
        const observedDetails = observed['ProviderDetails'] as Record<string, unknown>;
        expect(observedDetails['client_secret']).toBe(SECRET_EXPR);
        expect(observedDetails['client_id'], 'a non-secret sibling is untouched').toBe('public-id');
        expect(observed['AttributeMapping']).toEqual({ email: 'email' });
        expect(observed['ProviderName']).toBe('oidc');
        expect(JSON.stringify(childState)).not.toContain(SECRET_PLAINTEXT);
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });

    it('closes the MIXED-leaf row too, which is what makes the rules constant load-bearing', async () => {
      smSend.mockResolvedValueOnce({
        SecretString: JSON.stringify({ client_secret: SECRET_PLAINTEXT }),
      });

      const mixedExpr = `postgres://appuser:${SECRET_EXPR}@db.example.com:5432/app`;
      const tmpl = template({
        Idp: {
          Type: 'AWS::Cognito::UserPoolIdentityProvider',
          Properties: {
            ProviderName: 'oidc',
            ProviderType: 'OIDC',
            UserPoolId: 'us-east-1_pool',
            ProviderDetails: { connection: mixedExpr },
          },
          Metadata: { 'aws:cdk:path': 'S/Idp' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc-DRIFTED-IN-AWS',
          ProviderDetails: {
            connection: `postgres://appuser:${SECRET_PLAINTEXT}@db.example.com:5432/app`,
          },
          AttributeMapping: { email: 'email' },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      expect(smSend).toHaveBeenCalled();
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        'Failed to resolve intrinsics in Properties'
      );

      const state = savedStateFor('S');
      const observed = state!.resources['Idp']!.observedProperties as Record<string, unknown>;
      expect(observed, 'the observed baseline was captured').toBeDefined();
      const observedDetails = observed['ProviderDetails'] as Record<string, unknown>;
      expect(observedDetails['connection']).toBe(mixedExpr);
      expect(observed['AttributeMapping'], 'the AWS-current value reached the record').toEqual({
        email: 'email',
      });
      expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
    });

    it('captures NO baseline when resolution threw, because the raw bag cannot position a redaction', async () => {
      const joinedSecret = {
        'Fn::Join': [
          '',
          ['{{resolve:secretsmanager:', { Ref: 'MissingSecretSibling' }, ':SecretString:pw::}}'],
        ],
      };
      const tmpl = template({
        Idp: {
          Type: 'AWS::Cognito::UserPoolIdentityProvider',
          Properties: {
            ProviderName: 'oidc',
            ProviderType: 'OIDC',
            UserPoolId: 'us-east-1_pool',
            ProviderDetails: { client_secret: joinedSecret },
          },
          Metadata: { 'aws:cdk:path': 'S/Idp' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc',
          ProviderDetails: { client_secret: SECRET_PLAINTEXT },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      expect(
        warnSpy.mock.calls.flat().join('\n'),
        'the resolution must actually have thrown, or this case tests nothing'
      ).toContain('Failed to resolve intrinsics in Properties');

      const state = savedStateFor('S');
      expect(state).toBeDefined();
      expect(
        JSON.stringify(state),
        'the decrypted readback must not reach the persisted record'
      ).not.toContain(SECRET_PLAINTEXT);
      expect(
        state!.resources['Idp']!.observedProperties,
        'no baseline is written when the position source is the raw template shape'
      ).toBeUndefined();
      expect(
        (state!.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>)[
          'client_secret'
        ],
        'the catch arm left the raw intrinsic in place'
      ).toEqual(joinedSecret);
    });

    it('captures NO baseline when a DOWNGRADED condition drops the reference from a resolved Fn::If', async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: { Stage: { Type: 'String' } }, // `Stage` has no `Default` on purpose, so it is unbindable.
        Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
        Resources: {
          Idp: {
            Type: 'AWS::Cognito::UserPoolIdentityProvider',
            Properties: {
              ProviderName: 'oidc',
              ProviderType: 'OIDC',
              UserPoolId: 'us-east-1_pool',
              ProviderDetails: {
                'Fn::If': [
                  'IsProd',
                  { client_secret: SECRET_EXPR },
                  { client_secret: 'dev-placeholder' },
                ],
              },
            },
            Metadata: { 'aws:cdk:path': 'S/Idp' },
          },
        },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc',
          ProviderDetails: { client_secret: SECRET_PLAINTEXT },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      const state = savedStateFor('S');
      expect(state).toBeDefined();
      expect(
        JSON.stringify(state),
        'the decrypted readback must not reach the persisted record'
      ).not.toContain(SECRET_PLAINTEXT);
      expect(
        state!.resources['Idp']!.observedProperties,
        'no baseline is written when the resolve dropped the reference'
      ).toBeUndefined();

      expect(
        warnSpy.mock.calls.flat().join('\n'),
        'resolution must NOT have thrown — this case is the succeeded-but-lost arm'
      ).not.toContain('Failed to resolve intrinsics in Properties');
      expect(
        (state!.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>)[
          'client_secret'
        ],
        'the downgraded condition selected the false branch'
      ).toBe('dev-placeholder');
    });

    it('captures NO baseline for a NESTED child whose resolution threw', async () => {
      const joinedSecret = {
        'Fn::Join': [
          '',
          ['{{resolve:secretsmanager:', { Ref: 'MissingSecretSibling' }, ':SecretString:pw::}}'],
        ],
      };
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-refusal-'));
      try {
        const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(
          childTemplatePath,
          JSON.stringify({
            Resources: {
              ChildIdp: {
                Type: 'AWS::Cognito::UserPoolIdentityProvider',
                Properties: {
                  ProviderName: 'oidc',
                  ProviderType: 'OIDC',
                  UserPoolId: 'us-east-1_pool',
                  ProviderDetails: { client_secret: joinedSecret },
                },
              },
            },
          })
        );
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
          readCurrentState: vi.fn(async () => ({
            ProviderName: 'oidc',
            ProviderDetails: { client_secret: SECRET_PLAINTEXT },
          })),
        });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['ChildIdp', 'idp-phys']]),
                nested: new Map(),
              },
            ],
          ]),
        });

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const childState = savedStateFor('P~Child');
        expect(childState, 'the child state record was written').toBeDefined();
        expect(
          JSON.stringify(childState),
          'the decrypted readback must not reach the CHILD record either'
        ).not.toContain(SECRET_PLAINTEXT);
        expect(
          childState!.resources['ChildIdp']!.observedProperties,
          'the child walk threads its OWN refusal set'
        ).toBeUndefined();
        expect(
          warnSpy.mock.calls.flat().join('\n'),
          "the child's resolution must actually have thrown"
        ).toContain('Failed to resolve intrinsics in Properties');
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });

    it('leaves a record with NO secret reference byte-identical to the readback', async () => {
      // `structuredClone` keeps production from mutating the very object `toEqual` compares
      // against.
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: { BucketName: 'my-bucket-name' },
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      const readback = {
        BucketName: 'my-bucket-name',
        Tags: [{ Key: 'owner', Value: 'platform' }],
        VersioningConfiguration: { Status: 'Enabled' },
      };
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })),
        readCurrentState: vi.fn(async () => structuredClone(readback)),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      const state = savedStateFor('S');
      expect(state!.resources['MyBucket']!.observedProperties).toEqual(readback);
    });
  });

  it('passes --resource overrides through as knownPhysicalId', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const importSpy = vi.fn(async () => ({ physicalId: 'manual-bucket', attributes: {} }));
    mockGetProvider.mockReturnValue({ import: importSpy });

    await runImport(['import', '--app', 'x', '--resource', 'MyBucket=manual-bucket', '--yes']);

    expect(importSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        logicalId: 'MyBucket',
        knownPhysicalId: 'manual-bucket',
      })
    );
  });

  it('hands provider.import() pseudo-parameter names resolved for the stack region', async () => {
    const zoneName = {
      'Fn::Join': [
        '',
        ['cdkd-test-', { Ref: 'AWS::AccountId' }, '-', { Ref: 'AWS::Region' }, '.internal.'],
      ],
    };
    const mixed = { 'Fn::Join': ['-', [{ Ref: 'AWS::Region' }, { Ref: 'Other' }]] };
    const tmpl = template({
      Zone: {
        Type: 'AWS::Route53::HostedZone',
        Properties: { Name: zoneName, Comment: mixed },
        Metadata: { 'aws:cdk:path': 'S/Zone' },
      },
      Other: { Type: 'AWS::SQS::Queue', Properties: {}, Metadata: { 'aws:cdk:path': 'S/Other' } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl, 'eu-west-1')] });
    mockHasProvider.mockReturnValue(true);
    const importSpy = vi.fn(async (input: { logicalId: string }) => ({
      physicalId: input.logicalId === 'Zone' ? 'Z123' : 'other-queue',
      attributes: {},
    }));
    mockGetProvider.mockReturnValue({ import: importSpy });
    mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['Other', 'other-queue']]) });

    await runImport(['import', '--app', 'x', '--dry-run']);

    const zoneCall = importSpy.mock.calls.find(([input]) => input.logicalId === 'Zone');
    expect(zoneCall?.[0]).toEqual(
      expect.objectContaining({
        region: 'eu-west-1',
        properties: {
          Name: 'cdkd-test-123456789012-eu-west-1.internal.',
          Comment: { 'Fn::Join': ['-', [{ Ref: 'AWS::Region' }, 'other-queue']] },
        },
      })
    );
  });

  it('dispatches through the registry registerAllProviders populated', async () => {
    const tmpl = template({
      Queue: { Type: 'AWS::SQS::Queue', Properties: {}, Metadata: { 'aws:cdk:path': 'S/Queue' } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const importSpy = vi.fn(async () => ({ physicalId: 'q', attributes: {} }));
    mockGetProvider.mockReturnValue({ import: importSpy });
    vi.mocked(registerAllProviders).mockClear();

    await runImport(['import', '--app', 'x', '--dry-run']);

    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(registerAllProviders)).toHaveBeenCalledTimes(1);
    const registered = vi.mocked(registerAllProviders).mock.calls[0]![0];
    expect(mockHasProvider.mock.contexts.length).toBeGreaterThan(0);
    for (const used of [...mockHasProvider.mock.contexts, ...mockGetProviderFor.mock.contexts]) {
      expect(used).toBe(registered);
    }
  });

  it('hands provider.import() a __proto__ template key as an own key, never the prototype', async () => {
    const tmpl = template({
      Zone: {
        Type: 'AWS::Route53::HostedZone',
        Properties: JSON.parse('{"__proto__": {"Name": "shadow"}}') as Record<string, unknown>,
        Metadata: { 'aws:cdk:path': 'S/Zone' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const importSpy = vi.fn(async () => null);
    mockGetProvider.mockReturnValue({ import: importSpy });

    await runImport(['import', '--app', 'x', '--dry-run']);

    const props = (importSpy.mock.calls[0] as unknown as [{ properties: Record<string, unknown> }])[0]
      .properties;
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    expect(Object.hasOwn(props, '__proto__')).toBe(true);
    expect(props['Name']).toBeUndefined();
  });

  it('--dry-run skips state save and the confirmation prompt', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    });

    await runImport(['import', '--app', 'x', '--dry-run']);

    expect(mockSaveState).not.toHaveBeenCalled();
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(/--dry-run: state will NOT be written/)
    );
  });

  it('respects "n" at the confirmation prompt', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    });
    readlineQuestion.mockResolvedValue('n');

    await runImport(['import', '--app', 'x']);

    expect(mockSaveState).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith('Import cancelled.');
  });

  it('the confirmation prompt renders the stack name without control characters', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S\u0007', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    });
    readlineQuestion.mockResolvedValue('n');

    await runImport(['import', '--app', 'x']);

    expect(readlineQuestion).toHaveBeenCalledWith(
      'Write state for S (us-east-1) with 1 resource(s)? [y/N] '
    );
  });

  it('REFUSES a non-interactive run, naming -y / --yes', async () => {
    setStdinIsTty(undefined);
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    });

    await expect(runImport(['import', '--app', 'x'])).rejects.toThrow();

    const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('CdkdError');
    expect(message).toContain('The cdkd import confirmation prompt cannot run');
    expect(message).toContain('-y / --yes');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(mockAcquireLock).toHaveBeenCalledTimes(1);
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
  });

  it('does not write state when zero resources were successfully imported', async () => {
    const tmpl = template({
      OnlyUnsupported: {
        Type: 'AWS::Foo::Bar',
        Properties: {},
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(false);

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/No resources were successfully imported/)
    );
  });

  it('rejects malformed --resource values', async () => {
    const tmpl = template({});
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });

    await expect(
      runImport(['import', '--app', 'x', '--resource', 'badformat', '--yes'])
    ).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/expects 'logicalId=physicalId'/);
  });

  // go-to-k/cdkd#9045: `cdkd import ... && cdkd deploy` went on after a failed import.
  describe('the exit code counts every resource the run was told to import', () => {
    const OUTCOMES = {
      imported: async () => ({ physicalId: 'found', attributes: {} }),
      failed: async () => {
        throw new Error('lookup denied');
      },
      missing: async () => null,
    };
    for (const outcome of ['imported', 'failed', 'missing'] as const) {
      for (const sibling of [true, false]) {
        for (const named of [true, false]) {
          for (const dryRun of [true, false]) {
            const partial = outcome === 'failed' || (named && outcome === 'missing');
            it(`${partial ? 2 : 0}: ${outcome}, ${named ? 'named' : 'automatic'}, ${sibling ? 'beside an imported one' : 'alone'}${dryRun ? ', --dry-run' : ''}`, async () => {
              const bucket = { Type: 'AWS::S3::Bucket', Properties: {} };
              mockSynthesize.mockResolvedValue({
                stacks: [stackInfo('S', template({ It: bucket, ...(sibling && { Good: bucket }) }))],
              });
              mockHasProvider.mockReturnValue(true);
              mockGetProvider.mockReturnValue({
                import: vi.fn(async (input: { logicalId: string }) =>
                  OUTCOMES[input.logicalId === 'It' ? outcome : 'imported']()
                ),
              });
              const args = ['import', '--app', 'x', '--yes'];
              if (named) args.push('--resource', 'It=it');
              if (named && sibling) args.push('--resource', 'Good=good');
              if (dryRun) args.push('--dry-run');
              await (partial ? runPartialImport(args) : runImport(args));
              const written = !dryRun && (sibling || outcome === 'imported');
              expect(mockSaveState.mock.calls.length > 0).toBe(written);
              expect(mockReleaseLock).toHaveBeenCalled();
              const told = errorSpy.mock.calls.some((c) => /were not imported: It\./.test(String(c[0])));
              expect(told).toBe(partial);
            });
          }
        }
      }
    }
  });

  // go-to-k/cdkd#9034
  it.each([
    ['a sibling named in the same run', ['--resource', 'B=other', '--resource', 'Pol=mine'], false],
    ['a sibling already in state', ['--resource', 'Pol=mine'], true],
  ])('refuses an id of another parent, where the template names %s', async (_label, args, inState) => {
    const tmpl = template({
      B: { Type: 'AWS::S3::Bucket', Properties: {} },
      Pol: { Type: 'AWS::S3::BucketPolicy', Properties: { Bucket: { Ref: 'B' }, PolicyDocument: { Statement: [] } } },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
        physicalId: input.knownPhysicalId,
        attributes: {},
      })),
    });
    if (inState) {
      mockGetState.mockResolvedValue({
        state: {
          version: 1,
          stackName: 'S',
          region: 'us-east-1',
          resources: {
            B: { physicalId: 'other', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] },
          },
          outputs: {},
          lastModified: 0,
        },
        etag: '"e"',
      });
    }
    await runPartialImport(['import', '--app', 'x', '--yes', ...args]);
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'names a resource with another Bucket than the template declares'
    );
  });

  it.each([
    ['a sibling already in state', 'sdk' as const, [], true],
    ['a resource Cloud Control manages', 'cc-api' as const, [], false],
    ['a sibling this run still looks up', 'sdk' as const, ['--auto', '--force'], false],
  ])('compares the parent with the recorded one: %s', async (_label, provisionedBy, args, refused) => {
    const tmpl = template({
      Pol: {
        Type: 'AWS::S3::BucketPolicy',
        Properties: { Bucket: { 'Fn::GetAtt': ['B', 'Name'] }, PolicyDocument: { Statement: [] } },
      },
      B: { Type: 'AWS::S3::Bucket', Properties: {} },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    const provider = {
      import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
        physicalId: input.knownPhysicalId ?? 'mine',
        attributes: {},
      })),
    };
    mockGetProvider.mockReturnValue(provider);
    mockGetProviderFor.mockReturnValue({ provider, provisionedBy });
    mockGetState.mockResolvedValue({
      state: {
        version: 1,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          B: { physicalId: 'recorded', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] },
        },
        outputs: {},
        lastModified: 0,
      },
      etag: '"e"',
    });
    const argv = ['import', '--app', 'x', '--yes', '--resource', 'Pol=mine', ...args];
    await (refused ? runPartialImport(argv) : runImport(argv));
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n').includes('another Bucket')).toBe(refused);
  });

  it('lock is released even when the import fails mid-flight', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => {
        throw new Error('AWS API blew up');
      }),
    });

    await runPartialImport(['import', '--app', 'x', '--yes']);

    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('names no payload logical id or type beside a --resource remedy on the import lines (go-to-k/cdkd#3950)', async () => {
    for (const { value } of PASTE_PAYLOADS) {
      errorSpy.mockClear();
      infoSpy.mockClear();
      const tmpl = template({
        [value]: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/Failed' } },
        [`${value}2`]: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/Missing' } },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string }) => {
          if (input.logicalId === value) {
            throw new Error("Cannot adopt it. Pass the parameter NAME instead: --resource '<logicalId>'='<parameterName>'.");
          }
          return null;
        }),
      });
      await runPartialImport(['import', '--app', 'x', '--yes']);
      const lines = [...errorSpy.mock.calls, ...infoSpy.mock.calls].map((c) => String(c[0]));
      const failed = lines.find((l) => l.startsWith('Failed to import '));
      expect(failed, value).toContain('Failed to import a logical id that is not a plain identifier (AWS::S3::Bucket)');
      const missing = lines.find((l) => l.includes('no matching AWS resource'));
      expect(missing, value).toContain("pass --resource '<logicalId>'='<physicalId>' to adopt it explicitly");
      const planRows = lines.filter((l) => l.includes('a logical id that is not a plain identifier (AWS::S3::Bucket)'));
      expect(planRows.length, value).toBeGreaterThanOrEqual(2);
      withPasteDir((dir) => {
        for (const line of [failed!, missing!, ...planRows]) {
          expectNoCommandBesideDisplay(line, value);
          expect(spansThatRun(line, dir), `${value}: ${line}`).toEqual([]);
        }
      });
    }
  }, 120_000);

  it('names no payload logical id, type or parameter name beside a command on the unresolved-intrinsics warning (go-to-k/cdkd#4226)', async () => {
    for (const { value } of PASTE_PAYLOADS) {
      const cases: { tmpl: CloudFormationTemplate; head: string; param?: true; echo?: true }[] = [
        {
          tmpl: template({
            [value]: {
              Type: 'AWS::Lambda::Permission',
              Properties: {
                FunctionName: { 'Fn::GetAtt': ['NotImportedFn', 'Arn'] },
                Action: 'lambda:InvokeFunction',
                Principal: 's3.amazonaws.com',
              },
              Metadata: { 'aws:cdk:path': 'S/Perm' },
            },
          }),
          head: 'imported resource a logical id that is not a plain identifier (AWS::Lambda::Permission): ',
        },
        {
          tmpl: template({
            Perm: {
              Type: value,
              Properties: {
                FunctionName: { 'Fn::GetAtt': ['NotImportedFn', 'Arn'] },
                Action: 'lambda:InvokeFunction',
                Principal: 's3.amazonaws.com',
              },
              Metadata: { 'aws:cdk:path': 'S/Perm' },
            },
          }),
          head: 'imported resource Perm (a resource type that is not a plain identifier): ',
        },
        {
          tmpl: {
            AWSTemplateFormatVersion: '2010-09-09',
            Parameters: { [value]: { Type: 'String' } },
            Resources: {
              Perm: {
                Type: 'AWS::Lambda::Permission',
                Properties: {
                FunctionName: { 'Fn::GetAtt': ['NotImportedFn', 'Arn'] },
                Action: 'lambda:InvokeFunction',
                Principal: 's3.amazonaws.com',
              },
                Metadata: { 'aws:cdk:path': 'S/Perm' },
              },
            },
          } as unknown as CloudFormationTemplate,
          head: 'imported resource Perm (AWS::Lambda::Permission): ',
          param: true,
        },
        {
          tmpl: template({
            Perm: {
              Type: 'AWS::Lambda::Permission',
              Properties: {
                FunctionName: { 'Fn::GetAtt': [value, 'Arn'] },
                Action: 'lambda:InvokeFunction',
                Principal: 's3.amazonaws.com',
              },
              Metadata: { 'aws:cdk:path': 'S/Perm' },
            },
          }),
          head: 'imported resource Perm (AWS::Lambda::Permission): ',
          echo: true,
        },
      ];
      for (const { tmpl, head, param, echo } of cases) {
        warnSpy.mockClear();
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'perm-id', attributes: {} })),
        });
        await runImport(['import', '--app', 'x', '--yes']);
        const warning = warnSpy.mock.calls
          .map((c) => String(c[0]))
          .find((l) => l.startsWith('Failed to resolve intrinsics in Properties'));
        expect(warning, value).toBeDefined();
        expect(warning, value).toContain(head);
        const lines = warning!.split('\n');
        expect(lines, value).toHaveLength(2);
        expect(lines[1], value).toMatch(/^State will be written with the raw intrinsic shape/);
        if (param) {
          expect(lines[1], value).toContain(
            'an import cannot bind (a parameter name that is not a plain identifier)'
          );
        }
        expectNoCommandBesideDisplay(warning!, value);
        const echoes = lines[0]!.includes(value);
        expect(echoes, value).toBe(echo === true);
        withPasteDir((dir) => {
          expect(
            spansThatRun(echoes ? lines[1]! : warning!, dir),
            `${value}: ${warning}`
          ).toEqual([]);
        });
      }
    }
  }, 120_000);

  it('names no payload resource type beside a --resource remedy on the import lines (go-to-k/cdkd#3950)', async () => {
    for (const { value } of PASTE_PAYLOADS) {
      errorSpy.mockClear();
      infoSpy.mockClear();
      const tmpl = template({
        Failed: { Type: value, Properties: {}, Metadata: { 'aws:cdk:path': 'S/Failed' } },
        Missing: { Type: value, Properties: {}, Metadata: { 'aws:cdk:path': 'S/Missing' } },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string }) => {
          if (input.logicalId === 'Failed') {
            throw new Error("Cannot adopt it. Pass the parameter NAME instead: --resource '<logicalId>'='<parameterName>'.");
          }
          return null;
        }),
      });
      await runPartialImport(['import', '--app', 'x', '--yes']);
      const lines = [...errorSpy.mock.calls, ...infoSpy.mock.calls].map((c) => String(c[0]));
      const failed = lines.find((l) => l.startsWith('Failed to import '));
      expect(failed, value).toContain('Failed to import Failed (a resource type that is not a plain identifier)');
      const planRows = lines.filter(
        (l) => l !== failed && /\b(Failed|Missing) \(a resource type that is not a plain identifier\)/.test(l)
      );
      expect(planRows.length, value).toBe(2);
      withPasteDir((dir) => {
        for (const line of [failed!, ...planRows]) {
          expectNoCommandBesideDisplay(line, value);
          expect(spansThatRun(line, dir), `${value}: ${line}`).toEqual([]);
        }
      });
    }
  }, 120_000);

  describe('selective vs auto mode (CDK CLI parity)', () => {
    const tmpl3 = () =>
      template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        MyFn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
          Metadata: { 'aws:cdk:path': 'S/MyFn' },
        },
        MyTable: {
          Type: 'AWS::DynamoDB::Table',
          Properties: { KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }] },
          Metadata: { 'aws:cdk:path': 'S/MyTable' },
        },
      });

    it('selective mode: --resource imports ONLY listed resources, others go out-of-scope', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockReturnValue(true);

      const bucketImport = vi.fn(async () => ({ physicalId: 'manual-bucket', attributes: {} }));
      const fnImport = vi.fn(async () => ({ physicalId: 'tagged-fn', attributes: {} }));
      const tableImport = vi.fn(async () => ({ physicalId: 'tagged-table', attributes: {} }));
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') return { import: bucketImport };
        if (t === 'AWS::Lambda::Function') return { import: fnImport };
        if (t === 'AWS::DynamoDB::Table') return { import: tableImport };
        return {};
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=manual-bucket', '--yes']);

      expect(bucketImport).toHaveBeenCalledTimes(1);
      expect(fnImport).not.toHaveBeenCalled();
      expect(tableImport).not.toHaveBeenCalled();

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, unknown> },
      ];
      expect(Object.keys(state.resources)).toEqual(['MyBucket']);

      const summaryCall = infoSpy.mock.calls.find((c) => String(c[0]).startsWith('Summary:'));
      expect(String(summaryCall?.[0])).toMatch(/2 out of scope/);
    });

    it('--auto with --resource: explicit ID for listed, tag-import for the rest', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockReturnValue(true);

      const bucketImport = vi.fn(async () => ({ physicalId: 'manual-bucket', attributes: {} }));
      const fnImport = vi.fn(async () => ({ physicalId: 'tagged-fn', attributes: {} }));
      const tableImport = vi.fn(async () => ({ physicalId: 'tagged-table', attributes: {} }));
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') return { import: bucketImport };
        if (t === 'AWS::Lambda::Function') return { import: fnImport };
        if (t === 'AWS::DynamoDB::Table') return { import: tableImport };
        return {};
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=manual-bucket',
        '--auto',
        '--yes',
      ]);

      expect(bucketImport).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'manual-bucket' })
      );
      expect(fnImport).toHaveBeenCalledWith(expect.objectContaining({ logicalId: 'MyFn' }));
      expect((fnImport.mock.calls[0]! as unknown[])[0]).not.toHaveProperty('knownPhysicalId');
      expect(tableImport).toHaveBeenCalledWith(expect.objectContaining({ logicalId: 'MyTable' }));
      expect((tableImport.mock.calls[0]! as unknown[])[0]).not.toHaveProperty('knownPhysicalId');

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, unknown> },
      ];
      expect(Object.keys(state.resources).sort()).toEqual(['MyBucket', 'MyFn', 'MyTable']);
    });

    it('no flags: auto-imports every resource via tags (cdkd default)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockReturnValue(true);

      const bucketImport = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
      const fnImport = vi.fn(async () => ({ physicalId: 'f', attributes: {} }));
      const tableImport = vi.fn(async () => ({ physicalId: 't', attributes: {} }));
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') return { import: bucketImport };
        if (t === 'AWS::Lambda::Function') return { import: fnImport };
        if (t === 'AWS::DynamoDB::Table') return { import: tableImport };
        return {};
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(bucketImport).toHaveBeenCalledTimes(1);
      expect(fnImport).toHaveBeenCalledTimes(1);
      expect(tableImport).toHaveBeenCalledTimes(1);
    });

    it('rejects --resource with a logical ID not in the template', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport(['import', '--app', 'x', '--resource', 'TypoLogicalId=foo', '--yes'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(/'TypoLogicalId'.*not in the synthesized template/);
    });
  });

  describe('provider-returned attributes (issue #1098)', () => {
    it('persists provider-returned attributes into the written state', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({
          physicalId: 'my-bucket-name',
          attributes: {
            Arn: 'arn:aws:s3:::my-bucket-name',
            DomainName: 'my-bucket-name.s3.amazonaws.com',
          },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.attributes).toEqual({
        Arn: 'arn:aws:s3:::my-bucket-name',
        DomainName: 'my-bucket-name.s3.amazonaws.com',
      });
    });

    it('leaves attributes as {} when the provider returns none', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'my-bucket-name' })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.attributes).toEqual({});
    });

    it('populated attributes let a downstream Fn::GetAtt resolve into persisted properties', async () => {
      const tmpl = template({
        MyRepo: {
          Type: 'AWS::CodeCommit::Repository',
          Properties: { RepositoryName: 'my-repo' },
          Metadata: { 'aws:cdk:path': 'S/MyRepo' },
        },
        MyPolicy: {
          Type: 'AWS::SQS::QueuePolicy',
          Properties: {
            Queues: [{ 'Fn::GetAtt': ['MyRepo', 'Arn'] }],
            PolicyDocument: { Version: '2012-10-17', Statement: [] },
          },
          Metadata: { 'aws:cdk:path': 'S/MyPolicy' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::CodeCommit::Repository') {
          return {
            import: vi.fn(async () => ({
              physicalId: 'my-repo',
              attributes: { Arn: 'arn:aws:codecommit:us-east-1:123456789012:my-repo' },
            })),
          };
        }
        return { import: vi.fn(async () => ({ physicalId: 'policy-1' })) };
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        {
          resources: Record<
            string,
            { properties: Record<string, unknown>; attributes: Record<string, unknown> }
          >;
        },
      ];
      expect(state.resources['MyPolicy']!.properties).toEqual({
        Queues: ['arn:aws:codecommit:us-east-1:123456789012:my-repo'],
        PolicyDocument: { Version: '2012-10-17', Statement: [] },
      });
      expect(state.resources['MyRepo']!.attributes).toEqual({
        Arn: 'arn:aws:codecommit:us-east-1:123456789012:my-repo',
      });
    });
  });

  describe('--resource-mapping-inline', () => {
    const oneResource = () =>
      template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });

    it('parses inline JSON and applies it as knownPhysicalId (selective mode)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);
      const importSpy = vi.fn(async () => ({ physicalId: 'inline-bucket', attributes: {} }));
      mockGetProvider.mockReturnValue({ import: importSpy });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource-mapping-inline',
        '{"MyBucket":"inline-bucket"}',
        '--yes',
      ]);

      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'inline-bucket' })
      );
    });

    it('accepts an empty JSON object (no overrides) — falls back to auto mode', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);
      const importSpy = vi.fn(async () => ({ physicalId: 'tagged-bucket', attributes: {} }));
      mockGetProvider.mockReturnValue({ import: importSpy });

      await runImport(['import', '--app', 'x', '--resource-mapping-inline', '{}', '--yes']);

      expect(importSpy).toHaveBeenCalledTimes(1);
      expect((importSpy.mock.calls[0]! as unknown[])[0]).not.toHaveProperty('knownPhysicalId');
    });

    it('rejects malformed inline JSON with a clear error', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource-mapping-inline',
          '{not valid json}',
          '--yes',
        ])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /Failed to parse --resource-mapping-inline as JSON/
      );
    });

    it('names no byte of malformed inline JSON in the refusal (issue #5254)', async () => {
      expectV8QuotesLeakToken();
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport(['import', '--app', 'x', '--resource-mapping-inline', LEAK_BODY, '--yes'])
      ).rejects.toThrow();
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
        `Failed to parse --resource-mapping-inline as JSON: invalid JSON; ${LEAK_BODY_BYTES} byte(s) read`
      );
      expectLeakTokenOnlyAtDebug({ debug: debugSpy, info: infoSpy, warn: warnSpy, error: errorSpy });
    });

    it('rejects inline JSON that is not an object (e.g. an array)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport(['import', '--app', 'x', '--resource-mapping-inline', '["a","b"]', '--yes'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /--resource-mapping-inline must be a JSON object/
      );
    });

    it('rejects inline JSON with non-string values', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource-mapping-inline',
          '{"MyBucket":123}',
          '--yes',
        ])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /--resource-mapping-inline: value for 'MyBucket' must be a string/
      );
    });

    it('rejects when both --resource-mapping and --resource-mapping-inline are passed', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource-mapping',
          'some-file.json',
          '--resource-mapping-inline',
          '{"MyBucket":"x"}',
          '--yes',
        ])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /--resource-mapping and --resource-mapping-inline are mutually exclusive/
      );
    });

    it('lets --resource override an entry from --resource-mapping-inline (CLI wins)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);
      const importSpy = vi.fn(async () => ({ physicalId: 'cli-bucket', attributes: {} }));
      mockGetProvider.mockReturnValue({ import: importSpy });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource-mapping-inline',
        '{"MyBucket":"inline-bucket"}',
        '--resource',
        'MyBucket=cli-bucket',
        '--yes',
      ]);

      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'cli-bucket' })
      );
    });
  });

  it('auto-selects the single stack when no positional arg is given', async () => {
    const tmpl = template({
      MyBucket: {
        Type: 'AWS::S3::Bucket',
        Properties: {},
        Metadata: { 'aws:cdk:path': 'S/MyBucket' },
      },
    });
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('OnlyOne', tmpl)] });
    mockHasProvider.mockReturnValue(true);
    mockGetProvider.mockReturnValue({
      import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
    });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledWith(
      'OnlyOne',
      'us-east-1',
      expect.objectContaining({ stackName: 'OnlyOne', region: 'us-east-1' }),
      {}
    );
  });

  describe('the rollback journal records the import (go-to-k/cdkd#4523)', () => {
    const twoBuckets = () =>
      template({
        MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
        Missing: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/Missing' } },
      });
    const provide = () => {
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async (input: { logicalId: string }) =>
          input.logicalId === 'MyBucket' ? { physicalId: 'b', attributes: {} } : null
        ),
      });
    };

    it('marks only the IMPORTED ids, before the state write', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('OnlyOne', twoBuckets())] });
      provide();
      mockMarkRollbackJournalImported.mockResolvedValue(['MyBucket']);

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockMarkRollbackJournalImported).toHaveBeenCalledTimes(1);
      expect(mockMarkRollbackJournalImported).toHaveBeenCalledWith('OnlyOne', 'us-east-1', [
        { logicalId: 'MyBucket', physicalId: 'b', resourceType: 'AWS::S3::Bucket' },
      ]);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockMarkRollbackJournalImported.mock.invocationCallOrder[0]).toBeLessThan(
        mockSaveState.mock.invocationCallOrder[0]!
      );
    });

    it('refuses, writing no state, when the journal cannot be marked', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('OnlyOne', twoBuckets())] });
      provide();
      mockMarkRollbackJournalImported.mockRejectedValue(new Error('AccessDenied on the journal'));

      await expect(runImport(['import', '--app', 'x', '--yes'])).rejects.toThrow('process.exit-mock');

      expect(mockSaveState).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
      const errors = errorSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
      expect(errors).toContain('state was NOT written');
      expect(errors).toContain('AccessDenied on the journal');
      expect(mockReleaseLock).toHaveBeenCalled();
    });

    it('a dry run marks nothing', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('OnlyOne', twoBuckets())] });
      provide();

      await runImport(['import', '--app', 'x', '--yes', '--dry-run']);

      expect(mockMarkRollbackJournalImported).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });
  });

  describe('--record-resource-mapping', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'cdkd-record-mapping-'));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const tmpl3 = () =>
      template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        MyFn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
          Metadata: { 'aws:cdk:path': 'S/MyFn' },
        },
        UntouchedUnsupported: {
          Type: 'AWS::Foo::Bar',
          Properties: {},
        },
      });

    it('writes the resolved mapping with only `imported` rows (skips not-found / unsupported / failed)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::Foo::Bar');
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return { import: vi.fn(async () => ({ physicalId: 'my-bucket-name', attributes: {} })) };
        }
        if (t === 'AWS::Lambda::Function') {
          return { import: vi.fn(async () => null) };
        }
        return {};
      });

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file, '--yes']);

      const body = readFileSync(file, 'utf-8');
      expect(body.endsWith('\n')).toBe(true);
      expect(body).toContain('  "MyBucket": "my-bucket-name"');
      const parsed = JSON.parse(body) as Record<string, string>;
      expect(parsed).toEqual({ MyBucket: 'my-bucket-name' });
      expect(parsed).not.toHaveProperty('MyFn');
      expect(parsed).not.toHaveProperty('UntouchedUnsupported');
    });

    it('writes `{}` when zero resources were imported (file is still produced)', async () => {
      const tmpl = template({
        OnlyUnsupported: { Type: 'AWS::Foo::Bar', Properties: {} },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(false);

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file, '--yes']);

      const body = readFileSync(file, 'utf-8');
      expect(body).toBe('{}\n');
    });

    it('writes the mapping even when the user says "no" to the confirmation prompt', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'declined-but-still-recorded', attributes: {} })),
      });
      readlineQuestion.mockResolvedValue('n');

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file]);

      expect(mockSaveState).not.toHaveBeenCalled();
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, string>;
      expect(parsed).toEqual({ MyBucket: 'declined-but-still-recorded' });
    });

    it('writes the mapping under --dry-run (state save still skipped)', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
      });

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file, '--dry-run']);

      expect(mockSaveState).not.toHaveBeenCalled();
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, string>;
      expect(parsed).toEqual({ MyBucket: 'b' });
    });

    it('logs an error but does NOT abort the import when the file path is unwritable', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
      });

      const unwritable = join(tmpDir, 'does', 'not', 'exist', 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', unwritable, '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const errorMessages = errorSpy.mock.calls.map((c) => String(c[0]));
      expect(errorMessages.some((m) => /Failed to write --record-resource-mapping/.test(m))).toBe(
        true
      );
    });

    it('records resolved physical IDs from --auto tag-based lookup (the typical use case)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl3())] });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::Foo::Bar');
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return { import: vi.fn(async () => ({ physicalId: 'auto-bucket', attributes: {} })) };
        }
        if (t === 'AWS::Lambda::Function') {
          return { import: vi.fn(async () => ({ physicalId: 'auto-fn', attributes: {} })) };
        }
        return {};
      });

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file, '--yes']);

      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, string>;
      expect(parsed).toEqual({ MyBucket: 'auto-bucket', MyFn: 'auto-fn' });
    });
  });

  describe('merge into existing state (selective mode)', () => {
    function existingState(extra: Record<string, unknown> = {}) {
      return {
        version: 2 as const,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          MyQueue: {
            physicalId: 'queue-arn',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q' },
            attributes: { Arn: 'queue-arn' },
            dependencies: [],
          },
          MyTopic: {
            physicalId: 'topic-arn',
            resourceType: 'AWS::SNS::Topic',
            properties: { TopicName: 't' },
            attributes: { TopicArn: 'topic-arn' },
            dependencies: [],
          },
          ...extra,
        },
        outputs: { ExistingOutput: 'preserved' },
        lastModified: 100,
      };
    }

    function templateWithBucket() {
      return template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        MyQueue: {
          Type: 'AWS::SQS::Queue',
          Properties: { QueueName: 'q' },
          Metadata: { 'aws:cdk:path': 'S/MyQueue' },
        },
        MyTopic: {
          Type: 'AWS::SNS::Topic',
          Properties: { TopicName: 't' },
          Metadata: { 'aws:cdk:path': 'S/MyTopic' },
        },
      });
    }

    const unsavedRollback = () => {
      const key = { physicalId: 'AKIANEWEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {}, attributes: {}, dependencies: [] };
      return {
        ...existingState({ Key: key }),
        supersededResources: [{ logicalId: 'Key', supersededAt: 1, state: key, heldForCredentialReaders: { holders: [] } }],
      };
    };
    const rotationJournal = {
      segments: [
        {
          timestamp: 1,
          operations: [
            {
              logicalId: 'Key', changeType: 'UPDATE', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIANEWEXAMPLE',
              readersPresent: true, readerStarted: true, startedReaders: ['Fn'],
              previousState: { physicalId: 'AKIAOLDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} },
            },
          ],
        },
      ],
    };

    it.each([
      ['whole-stack', []],
      ['selective', ['--resource', 'MyBucket=b']],
    ])('a %s import stops on a rollback whose result was never saved (#9008)', async (_l, flags) => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: unsavedRollback(), etag: '"e"' });
      mockLoadRollbackJournal.mockResolvedValue(rotationJournal);
      mockHasProvider.mockReturnValue(true);
      const imported = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
      mockGetProvider.mockImplementation(() => ({ import: imported }));
      await expect(runImport(['import', '--app', 'x', ...flags, '--yes'])).rejects.toThrow();
      expect(mockLoadRollbackJournal).toHaveBeenCalledWith('S', 'us-east-1');
      expect(imported).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('stops before any write when the state changed between its read and its lock (#9008)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState
        .mockResolvedValueOnce({ state: existingState(), etag: '"e"' })
        .mockResolvedValueOnce({ state: existingState(), etag: '"other"' });
      mockHasProvider.mockReturnValue(true);
      const imported = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
      mockGetProvider.mockImplementation(() => ({ import: imported }));
      await expect(runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes'])).rejects.toThrow();
      expect(imported).not.toHaveBeenCalled();
      expect(mockMarkRollbackJournalImported).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('an import of a stack no rollback left unsaved reads no journal (#9008)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: existingState(), etag: '"e"' });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({ import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) }));
      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockLoadRollbackJournal).not.toHaveBeenCalled();
    });

    it('marks only the imported row on the rollback journal, not the preserved ones', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: existingState(), etag: '"existing-etag"' });
      mockHasProvider.mockReturnValue(true);
      const bucketImport = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') return { import: bucketImport };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(mockMarkRollbackJournalImported).toHaveBeenCalledTimes(1);
      expect(mockMarkRollbackJournalImported.mock.calls[0]![2]).toEqual([
        { logicalId: 'MyBucket', physicalId: 'b', resourceType: 'AWS::S3::Bucket' },
      ]);
      // The state it replaces, from which a key only the journal names is found.
      expect(mockMarkRollbackJournalImported.mock.calls[0]![3]).toMatchObject(existingState());
    });

    it('selective merge preserves unlisted existing resources without --force', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState(),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      const bucketImport = vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} }));
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') return { import: bucketImport };
        return { import: vi.fn(async () => null) };
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=cdkd-test-my-bucket',
        '--yes',
      ]);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state, options] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        {
          resources: Record<string, { physicalId: string; resourceType: string }>;
          outputs: Record<string, string>;
        },
        { expectedEtag?: string; migrateLegacy?: boolean },
      ];

      expect(Object.keys(state.resources).sort()).toEqual(['MyBucket', 'MyQueue', 'MyTopic']);
      expect(state.resources['MyBucket']?.physicalId).toBe('cdkd-test-my-bucket');
      expect(state.resources['MyQueue']?.physicalId).toBe('queue-arn');
      expect(state.resources['MyTopic']?.physicalId).toBe('topic-arn');
      expect(state.outputs).toEqual({ ExistingOutput: 'preserved' });
      expect(options.expectedEtag).toBe('"existing-etag"');
    });

    it('refuses an existing record whose resources map is unreadable, qualified with this run`s bucket', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: { ...existingState(), resources: null as unknown as Record<string, never> },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      await expect(
        runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
      ).rejects.toThrow();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain("no readable 'resources' map");
      expect(message).toContain('--json --state-bucket test-bucket');
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    for (const [label, bag] of [
      ['null', null],
      ['a string', 'abcdef'],
      ['a list', ['a', 'b']],
    ] as const) {
      it(`refuses an existing record whose outputs bag is ${label}, and writes nothing`, async () => {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        mockGetState.mockResolvedValueOnce({
          state: { ...existingState(), outputs: bag as unknown as Record<string, unknown> },
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
        }));

        await expect(
          runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
        ).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain(`'outputs'`);
        expect(message).not.toContain(`'resources'`);
        expect(message).toContain('--json --state-bucket test-bucket');
        expect(
          mockSaveState,
          'cdkd import saved over a record whose outputs bag it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    for (const [label, row] of [
      ['null', null],
      ['a string', 'abc'],
      ['a list', [{ physicalId: 'p', resourceType: 'AWS::SQS::Queue' }]],
      ['an object with no resourceType', { physicalId: 'p', properties: {} }],
    ] as const) {
      it(`refuses a SELECTIVE import over an existing record whose row is ${label}, and writes nothing`, async () => {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        mockGetState.mockResolvedValueOnce({
          state: existingState({ Broken: row }),
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        const importFn = vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} }));
        mockGetProvider.mockImplementation(() => ({ import: importFn }));

        await expect(
          runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
        ).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain('Broken');
        expect(message).toContain('cannot be read as resources');
        expect(message).not.toContain("no readable 'resources' map");
        expect(message).toContain('Nothing was locked');
        expect(message).toContain('--json --state-bucket test-bucket');
        expect(mockAcquireLock, 'the lock was taken before the refusal').not.toHaveBeenCalled();
        expect(importFn, 'a provider import ran before the refusal').not.toHaveBeenCalled();
        expect(
          mockSaveState,
          'cdkd import saved a record carrying a row it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    it('does NOT refuse the selective re-import OF the broken row — `--resource Broken=… --force` is its repair', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ MyBucket: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
      }));

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=cdkd-test-my-bucket',
        '--force',
        '--yes',
      ]);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(mockSaveState).toHaveBeenCalled();
      const saved = mockSaveState.mock.calls[0]!.find(
        (a: unknown) => a !== null && typeof a === 'object' && 'resources' in (a as object)
      ) as { resources: Record<string, { physicalId?: string } | null> } | undefined;
      expect(saved, 'no state record reached saveState').toBeDefined();
      expect(saved!.resources['MyBucket']?.physicalId).toBe('cdkd-test-my-bucket');
      expect(saved!.resources['MyQueue']?.physicalId).toBe('queue-arn');
    });

    it('refuses BEFORE saving when the listed broken row`s import did not succeed — the exemption is a promise, not a pass', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ MyBucket: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async (input: { logicalId: string }) => {
          if (input.logicalId === 'MyBucket') throw new Error('bucket vanished mid-import');
          return { physicalId: 'imported', attributes: {} };
        }),
      }));

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=cdkd-test-my-bucket',
          '--resource',
          'MyQueue=queue-arn',
          '--force',
          '--yes',
        ])
      ).rejects.toThrow();
      const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(errored).toContain('MyBucket');
      expect(errored).toContain('their import did not succeed');
      expect(errored).toContain('--json --state-bucket test-bucket');
      expect(errored).not.toContain('Nothing was locked');
      expect(mockReleaseLock).toHaveBeenCalled();
      expect(
        mockSaveState,
        'cdkd import saved a record still carrying the row it could not re-import'
      ).not.toHaveBeenCalled();
    });

    it('refuses BEFORE the confirmation prompt on a real run without --yes', async () => {
      readlineQuestion.mockResolvedValue('y');
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ MyBucket: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async (input: { logicalId: string }) => {
          if (input.logicalId === 'MyBucket') throw new Error('bucket vanished mid-import');
          return { physicalId: 'imported', attributes: {} };
        }),
      }));

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=cdkd-test-my-bucket',
          '--resource',
          'MyQueue=queue-arn',
          '--force',
        ])
      ).rejects.toThrow();
      const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(errored).toContain('their import did not succeed');
      expect(readlineQuestion, 'the prompt was asked before the refusal').not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('refuses the same way under --dry-run, so the preview cannot say "re-run without --dry-run" for a run that then refuses', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ MyBucket: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async (input: { logicalId: string }) => {
          if (input.logicalId === 'MyBucket') throw new Error('bucket vanished mid-import');
          return { physicalId: 'imported', attributes: {} };
        }),
      }));

      await expect(
        runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=cdkd-test-my-bucket',
          '--resource',
          'MyQueue=queue-arn',
          '--force',
          '--dry-run',
        ])
      ).rejects.toThrow();
      const errored = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(errored).toContain('MyBucket');
      expect(errored).toContain('their import did not succeed');
      const infos = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(infos).not.toContain('Re-run without --dry-run to apply');
      expect(mockReleaseLock).toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('does NOT refuse a whole-stack --force import over the same row, which replaces the map', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ Broken: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'imported', attributes: {} })),
      }));

      await runImport(['import', '--app', 'x', '--force', '--yes']);
      expect(mockSaveState).toHaveBeenCalled();
      const saved = mockSaveState.mock.calls[0]!.find(
        (a: unknown) => a !== null && typeof a === 'object' && 'resources' in (a as object)
      ) as { resources: Record<string, unknown> } | undefined;
      expect(saved, 'no state record reached saveState').toBeDefined();
      expect(saved!.resources['Broken']).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('does NOT refuse a --migrate-from-cloudformation import over the same row either — the other recovery route', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({ Broken: null }),
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'imported', attributes: {} })),
      }));
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([
          ['MyBucket', 'cdkd-test-my-bucket'],
          ['MyQueue', 'queue-arn'],
          ['MyTopic', 'topic-arn'],
        ]),
        nested: new Map(),
      });

      await runImport(['import', 'S', '--app', 'x', '--force', '--yes', '--migrate-from-cloudformation']);
      expect(mockSaveState).toHaveBeenCalled();
      const saved = mockSaveState.mock.calls[0]!.find(
        (a: unknown) => a !== null && typeof a === 'object' && 'resources' in (a as object)
      ) as { resources: Record<string, unknown> } | undefined;
      expect(saved, 'no state record reached saveState').toBeDefined();
      expect(saved!.resources['Broken']).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    for (const [label, container] of [
      ['null', null],
      ['a string', 'abc'],
      ['a number', 5],
      ['a plain object', {}],
    ] as const) {
      it(`refuses an existing record whose orphans container is ${label}, and writes nothing`, async () => {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        mockGetState.mockResolvedValueOnce({
          state: { ...existingState(), orphans: container as unknown as [] },
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
        }));

        await expect(
          runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
        ).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain(`'orphans'`);
        expect(message).not.toContain(`'resources'`);
        expect(message).not.toContain(`'outputs'`);
        expect(message).toContain('--json --state-bucket test-bucket');
        expect(
          mockSaveState,
          'cdkd import saved a record whose orphans container it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    for (const [label, row] of [
      ['null', null],
      ['a number', 5],
      ['no `state`', { logicalId: 'Gone', orphanedAt: 1 }],
      ['a non-string `logicalId`', { logicalId: 5, orphanedAt: 1, state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {} } }],
      ['an empty object', {}],
      [
        'a torn `properties` map',
        { logicalId: 'Gone', orphanedAt: 1, state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: 'abcdef' } },
      ],
      [
        'a torn `attributes` map',
        { logicalId: 'Gone', orphanedAt: 1, state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {}, attributes: 5 } },
      ],
      [
        'no `physicalId`',
        { logicalId: 'Gone', orphanedAt: 1, state: { resourceType: 'AWS::SQS::Queue', properties: {} } },
      ],
    ] as const) {
      it(`refuses an existing record whose orphans list holds a row that is ${label}`, async () => {
        const usable = {
          logicalId: 'Keep',
          orphanedAt: 1,
          state: { physicalId: 'live-keep', resourceType: 'AWS::SQS::Queue', properties: {} },
        };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        mockGetState.mockResolvedValueOnce({
          state: { ...existingState(), orphans: [usable, row] as unknown as [] },
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
        }));

        await expect(
          runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
        ).rejects.toThrow();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain('--state-bucket test-bucket');
        expect(message).toContain('rollback-orphan record(s)');
        expect(message).not.toContain("has no readable 'orphans' list");
        expect(
          mockSaveState,
          'cdkd import saved a record holding a row it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    it('refuses an existing record whose orphans list holds two rows sharing a `logicalId`', async () => {
      const twin = (physicalId: string) => ({
        logicalId: 'Twin',
        orphanedAt: 1,
        state: { physicalId, resourceType: 'AWS::SQS::Queue', properties: {} },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: { ...existingState(), orphans: [twin('live-1'), twin('live-2')] as unknown as [] },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
      }));

      await expect(
        runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes'])
      ).rejects.toThrow();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('2 rollback-orphan record(s)');
      expect(message).toContain('shares it with another row');
      expect(
        mockSaveState,
        'cdkd import saved a record holding two rows sharing a logicalId'
      ).not.toHaveBeenCalled();
    });

    it('FLOOR: two rows under DISTINCT ids are still imported', async () => {
      const row = (logicalId: string, physicalId: string) => ({
        logicalId,
        orphanedAt: 1,
        state: { physicalId, resourceType: 'AWS::SQS::Queue', properties: {} },
      });
      mockSaveState.mockClear();
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: {
          ...existingState(),
          orphans: [row('Twin', 'live-1'), row('Other', 'live-2')] as unknown as [],
        },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
      }));
      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=cdkd-test-my-bucket', '--yes']);
      expect(mockSaveState, 'the control never saved, so it proves nothing').toHaveBeenCalled();
    });

    it('FLOOR: a populated, an empty and an ABSENT orphans container are all still imported', async () => {
      for (const container of [
        [
          {
            logicalId: 'Gone',
            orphanedAt: 1,
            state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {} },
          },
        ],
        [],
        undefined,
      ]) {
        mockSaveState.mockClear();
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        // Delete the key: an own `orphans: undefined` is a different record from an absent one.
        const state = { ...existingState() } as Record<string, unknown>;
        if (container === undefined) delete state['orphans'];
        else state['orphans'] = container;
        mockGetState.mockResolvedValueOnce({
          state: state as unknown as ReturnType<typeof existingState>,
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
        }));

        await runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=cdkd-test-my-bucket',
          '--yes',
        ]);
        expect(mockSaveState, `orphans container ${JSON.stringify(container)}`).toHaveBeenCalledTimes(
          1
        );
      }
    });

    it('FLOOR: a populated, an empty and an ABSENT outputs bag are all still imported', async () => {
      for (const bag of [{ ExistingOutput: 'preserved' }, {}, undefined]) {
        mockSaveState.mockClear();
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
        mockGetState.mockResolvedValueOnce({
          state: { ...existingState(), outputs: bag as unknown as Record<string, unknown> },
          etag: '"existing-etag"',
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
        }));

        await runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=cdkd-test-my-bucket',
          '--yes',
        ]);
        expect(mockSaveState, `outputs bag ${JSON.stringify(bag)}`).toHaveBeenCalledTimes(1);
      }
    });

    it('carries the existing record export set forward with its outputs (#2193)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: { ...existingState(), exportNames: ['ExistingOutput'] },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { outputs: Record<string, string>; exportNames?: string[] },
      ];
      expect(state.outputs).toEqual({ ExistingOutput: 'preserved' });
      expect(state.exportNames).toEqual(['ExistingOutput']);
    });

    it('keeps a pre-v9 record\'s exports: every carried key it stored (#2193, #9138)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: existingState(), etag: '"existing-etag"' });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { exportNames?: string[] },
      ];
      // A legacy record's every stored key is an export; carrying it keeps that set, now listed.
      expect(state.exportNames).toEqual(['ExistingOutput']);
    });

    it('records the Outputs a selective import resolves beside the stored ones (#9138)', async () => {
      const tmpl = templateWithBucket();
      tmpl.Outputs = {
        BucketName: { Value: { Ref: 'MyBucket' }, Export: { Name: 'S:BucketName' } },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockGetState.mockResolvedValueOnce({
        state: { ...existingState(), exportNames: ['ExistingOutput'] },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { outputs: Record<string, string>; exportNames?: string[] },
      ];
      expect(state.outputs).toEqual({
        ExistingOutput: 'preserved',
        BucketName: 'b',
        'S:BucketName': 'b',
      });
      expect([...(state.exportNames ?? [])].sort()).toEqual(['ExistingOutput', 'S:BucketName']);
    });

    it('records the Outputs of a fresh import and their export set (#9138)', async () => {
      const tmpl = templateWithBucket();
      tmpl.Outputs = {
        BucketName: { Value: { Ref: 'MyBucket' }, Export: { Name: 'S:BucketName' } },
        Plain: { Value: { Ref: 'MyBucket' } },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockGetState.mockResolvedValue(null);
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        if (t === 'AWS::SQS::Queue')
          return { import: vi.fn(async () => ({ physicalId: 'q', attributes: {} })) };
        if (t === 'AWS::SNS::Topic')
          return { import: vi.fn(async () => ({ physicalId: 't', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { outputs: Record<string, string>; exportNames?: string[] },
      ];
      expect(state.outputs).toEqual({ BucketName: 'b', 'S:BucketName': 'b', Plain: 'b' });
      expect(state.exportNames).toEqual(['S:BucketName']);
    });

    it('publishes the exports to the index only after the state save (#9138)', async () => {
      const { ExportIndexStore } = await import('../../../src/state/export-index-store.js');
      const publish = vi.spyOn(ExportIndexStore.prototype, 'updateForStack').mockResolvedValue();
      try {
        const tmpl = templateWithBucket();
        tmpl.Outputs = {
          BucketName: { Value: { Ref: 'MyBucket' }, Export: { Name: 'S:BucketName' } },
        };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        const known = { ...existingState(), exportNames: [] };
        mockGetState.mockResolvedValueOnce({ state: known, etag: '"existing-etag"' });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation((t: string) => {
          if (t === 'AWS::S3::Bucket')
            return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
          return { import: vi.fn(async () => null) };
        });

        await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish.mock.calls[0]!.slice(0, 3)).toEqual(['S', 'us-east-1', { 'S:BucketName': 'b' }]);
        expect(publish.mock.invocationCallOrder[0]!).toBeGreaterThan(
          mockSaveState.mock.invocationCallOrder[0]!
        );

        publish.mockClear();
        mockGetState.mockResolvedValueOnce({ state: known, etag: '"existing-etag"' });
        mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));
        await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']).catch(
          () => undefined
        );
        expect(publish).not.toHaveBeenCalled();
      } finally {
        publish.mockRestore();
      }
    });

    it('DROPS the existing skipped-outputs record while carrying the outputs bag (#2740)', async () => {
      const record = { Broken: 'digest-recorded-by-the-last-deploy' };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: { ...existingState(), skippedOutputs: record },
        etag: '"existing-etag"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { outputs: Record<string, string>; skippedOutputs?: Record<string, string> },
      ];
      expect(state.outputs).toEqual({ ExistingOutput: 'preserved' });
      expect('skippedOutputs' in state).toBe(false);
    });

    it('does not invent a skipped-outputs record for an existing record without one (#2740)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: existingState(), etag: '"existing-etag"' });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket')
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { skippedOutputs?: Record<string, string> },
      ];
      expect('skippedOutputs' in state).toBe(false);
    });

    it('logs the merge plan with the preserved-resource count', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState(),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        }
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const mergeLog = infoSpy.mock.calls.find((c) => /Merging into existing state/.test(String(c[0])));
      expect(mergeLog).toBeTruthy();
      expect(String(mergeLog?.[0])).toMatch(/preserving 2 unlisted resource/);
      expect(String(mergeLog?.[0])).not.toMatch(/overwriting/);
    });

    it('rejects without --force when a listed override would overwrite an existing entry', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'old-bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'new-bucket-name', attributes: {} })),
      });

      await expect(
        runImport(['import', '--app', 'x', '--resource', 'MyBucket=new-bucket-name', '--yes'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(
        /would overwrite resource\(s\) already in state: MyBucket/
      );
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(/--force/);
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('overwrites the listed entry and preserves unlisted ones with --force', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'old-bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'new-bucket-name', attributes: {} })),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=new-bucket-name',
        '--force',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { physicalId: string }> },
      ];
      expect(state.resources['MyBucket']?.physicalId).toBe('new-bucket-name');
      expect(state.resources['MyQueue']?.physicalId).toBe('queue-arn');
      expect(state.resources['MyTopic']?.physicalId).toBe('topic-arn');
    });

    it('re-importing at the SAME physical id preserves previously-stored attributes', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::bucket-name' },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      // Explicit `{}`, not an omitted field: that is what shipped providers return.
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'bucket-name', attributes: {} })),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=bucket-name',
        '--force',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.attributes).toEqual({
        Arn: 'arn:aws:s3:::bucket-name',
      });
    });

    it('a DEGRADED import reporting an EMPTY map preserves the stored attributes', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Id: 'bucket-name', NameServers: ['ns-1.example.com'] },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'bucket-name', attributes: {} })),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=bucket-name',
        '--force',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.attributes).toEqual({
        Id: 'bucket-name',
        NameServers: ['ns-1.example.com'],
      });
    });

    it('a PARTIAL map is non-empty, so it REPLACES the stored attributes wholesale', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Id: 'bucket-name', NameServers: ['ns-1.example.com'] },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({
          physicalId: 'bucket-name',
          attributes: { Id: 'bucket-name' },
        })),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=bucket-name',
        '--force',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.attributes).toEqual({ Id: 'bucket-name' });
      expect(state.resources['MyBucket']!.attributes['NameServers']).toBeUndefined();
    });

    it('re-importing at a DIFFERENT physical id does NOT carry stale attributes over', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'old-bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::old-bucket-name' },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'new-bucket-name', attributes: {} })),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=new-bucket-name',
        '--force',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { physicalId: string; attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']!.physicalId).toBe('new-bucket-name');
      expect(state.resources['MyBucket']!.attributes).toEqual({});
    });

    it('selective merge leaves an unlisted existing resource\'s own attributes intact', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({ state: existingState(), etag: '"e"' });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return {
            import: vi.fn(async () => ({ physicalId: 'cdkd-test-my-bucket', attributes: {} })),
          };
        }
        return { import: vi.fn(async () => null) };
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=cdkd-test-my-bucket',
        '--yes',
      ]);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { attributes: Record<string, unknown> }> },
      ];
      expect(state.resources['MyQueue']!.attributes).toEqual({ Arn: 'queue-arn' });
      expect(state.resources['MyTopic']!.attributes).toEqual({ TopicArn: 'topic-arn' });
    });

    it('forwards migrateLegacy when the existing state was loaded from the v1 layout', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState(),
        etag: '"legacy-etag"',
        migrationPending: true,
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        }
        return { import: vi.fn(async () => null) };
      });

      await runImport(['import', '--app', 'x', '--resource', 'MyBucket=b', '--yes']);

      const [, , , options] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        unknown,
        { expectedEtag?: string; migrateLegacy?: boolean },
      ];
      expect(options.expectedEtag).toBe('"legacy-etag"');
      expect(options.migrateLegacy).toBe(true);
    });

    it('auto-mode --force on existing state still wipes unlisted entries (whole-stack semantics)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          DriftedResource: {
            physicalId: 'orphan',
            resourceType: 'AWS::Foo::Bar',
            properties: {},
            attributes: {},
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::S3::Bucket') {
          return { import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })) };
        }
        if (t === 'AWS::SQS::Queue') {
          return { import: vi.fn(async () => ({ physicalId: 'q', attributes: {} })) };
        }
        if (t === 'AWS::SNS::Topic') {
          return { import: vi.fn(async () => ({ physicalId: 't', attributes: {} })) };
        }
        return {};
      });

      await runImport(['import', '--app', 'x', '--force', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, unknown>; outputs: Record<string, string> },
      ];
      expect(Object.keys(state.resources).sort()).toEqual(['MyBucket', 'MyQueue', 'MyTopic']);
      expect(state.resources['DriftedResource']).toBeUndefined();
      expect(state.outputs).toEqual({ ExistingOutput: 'preserved' });
    });
  });

  describe('dependencies persisted to state (#1032)', () => {
    it('drops only definitively excluded targets when importing a child (#8226)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-child-deps-'));
      try {
        const childPath = join(dir, 'Child.nested.template.json');
        const parameter = { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'x' } };
        writeFileSync(
          childPath,
          JSON.stringify({
            Parameters: { Stage: { Type: 'String', Default: 'dev' } },
            Conditions: {
              Disabled: { 'Fn::Equals': ['dev', 'prod'] },
              FromParent: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
            },
            Resources: {
              Absent: { ...parameter, Condition: 'Disabled' },
              Uncertain: { ...parameter, Condition: 'FromParent' },
              Reader: {
                ...parameter,
                Properties: {
                  Type: 'String',
                  Value: {
                    'Fn::If': [
                      'Disabled',
                      { Ref: 'Absent' },
                      { 'Fn::If': ['FromParent', { Ref: 'Uncertain' }, 'x'] },
                    ],
                  },
                },
              },
            },
          })
        );
        const root = template({
          Child: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'u', Parameters: { Stage: 'dev' } },
          },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', root), nestedTemplates: { Child: childPath } }],
        });
        mockHasProvider.mockImplementation((type: string) => type !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async ({ logicalId }: { logicalId: string }) =>
            logicalId === 'Reader' ? { physicalId: 'reader', attributes: {} } : null
          ),
        });
        const arn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', arn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: arn,
                physicalId: arn,
                resources: new Map([['Reader', 'reader']]),
                nested: new Map(),
              },
            ],
          ]),
        });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const saved = mockSaveState.mock.calls.find((c) => c[0] === 'P~Child')![2] as StackState;
        expect(Object.keys(saved.resources)).toEqual(['Reader']);
        expect(saved.resources.Reader?.dependencies).toEqual(['Uncertain']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([false, true])(
      'selective import with a conditional target already tracked = %s (#8226)',
      async (tracked) => {
        const parameter = { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'x' } };
        const tmpl: CloudFormationTemplate = {
          Conditions: { Enabled: { 'Fn::Equals': ['dev', 'prod'] } },
          Resources: {
            Optional: { ...parameter, Condition: 'Enabled' },
            Reader: {
              ...parameter,
              Properties: {
                Type: 'String',
                Value: { 'Fn::If': ['Enabled', { Ref: 'Optional' }, 'x'] },
              },
            },
          },
        };
        if (tracked) {
          mockGetState.mockResolvedValueOnce({
            state: {
              version: STATE_SCHEMA_VERSION_CURRENT,
              stackName: 'S',
              region: 'us-east-1',
              lastModified: 0,
              outputs: {},
              resources: {
                Optional: {
                  physicalId: 'optional',
                  resourceType: parameter.Type,
                  properties: parameter.Properties,
                },
              },
            },
            etag: '"prior"',
          });
        }
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async () => ({ physicalId: 'reader', attributes: {} })),
        }));
        await runImport(['import', '--app', 'x', '--resource', 'Reader=reader', '--yes']);
        const saved = mockSaveState.mock.calls[0]![2] as StackState;
        expect(saved.resources.Reader?.dependencies).toEqual(tracked ? ['Optional'] : []);
      }
    );

    it.each(
      ['AWS::StackName', 'AWS::StackId', 'Stage'].flatMap((name) => [
        { Ref: name },
        { 'Fn::Sub': '${' + name + '}' },
      ])
    )(
      'keeps the dependency across two selective imports when %j is uncertain (#8226)',
      async (expression) => {
        const parameter = { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'x' } };
        const tmpl: CloudFormationTemplate = {
          Parameters: { Stage: { Type: 'String', Default: 'dev' } },
          Conditions: { Enabled: { 'Fn::Equals': [expression, 'other'] } },
          Resources: {
            Optional: { ...parameter, Condition: 'Enabled' },
            Reader: {
              ...parameter,
              Properties: {
                Type: 'String',
                Value: { 'Fn::If': ['Enabled', { Ref: 'Optional' }, 'x'] },
              },
            },
          },
        };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async ({ logicalId }: { logicalId: string }) => ({
            physicalId: logicalId.toLowerCase(),
            attributes: {},
          })),
        });
        await runImport(['import', '--app', 'x', '--resource', 'Reader=reader', '--yes']);
        const first = mockSaveState.mock.calls[0]![2] as StackState;
        expect(Object.keys(first.resources)).toEqual(['Reader']);
        mockGetState.mockResolvedValueOnce({ state: first, etag: '"prior"' });
        await runImport(['import', '--app', 'x', '--resource', 'Optional=optional', '--force', '--yes']);
        const second = mockSaveState.mock.calls.at(-1)![2] as StackState;
        expect(second.resources.Optional?.physicalId).toBe('optional');
        expect(second.resources.Reader?.dependencies).toEqual(['Optional']);
      }
    );

    it('filters template Parameter names from imported dependencies', async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: { Env: { Type: 'String', Default: 'dev' } },
        Resources: {
          MyQueue: {
            Type: 'AWS::SQS::Queue',
            Properties: { QueueName: 'q' },
            Metadata: { 'aws:cdk:path': 'S/MyQueue' },
          },
          MyBucket: {
            Type: 'AWS::S3::Bucket',
            Properties: {
              BucketName: { Ref: 'Env' },
              Tag: { Ref: 'MyQueue' },
            },
            Metadata: { 'aws:cdk:path': 'S/MyBucket' },
          },
        },
      };
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => ({
        import: vi.fn(async () =>
          t === 'AWS::S3::Bucket'
            ? { physicalId: 'bucket-phys', attributes: {} }
            : { physicalId: 'queue-phys', attributes: {} }
        ),
      }));

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=bucket-phys',
        '--resource',
        'MyQueue=queue-phys',
        '--yes',
      ]);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { dependencies: string[] }> },
      ];
      expect(state.resources['MyBucket']?.dependencies).toEqual(['MyQueue']);
      expect(state.resources['MyQueue']?.dependencies).toEqual([]);
    });
  });

  describe('--migrate-from-cloudformation', () => {
    const oneResource = () =>
      template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });

    function setupHappyPath(cfnPhysical = 'cfn-resolved-bucket'): {
      importSpy: ReturnType<typeof vi.fn>;
    } {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
      mockHasProvider.mockReturnValue(true);
      const importSpy = vi.fn(async () => ({ physicalId: cfnPhysical, attributes: {} }));
      mockGetProvider.mockReturnValue({ import: importSpy });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['MyBucket', cfnPhysical]]),
        nested: new Map(),
      });
      return { importSpy };
    }

    describe('deployed-parameter comparison wiring (#2854)', () => {
      const LIVE = 'live-decrypted-2854-wiring';
      const paramTemplate = (): CloudFormationTemplate => ({
        ...template({
          MyBucket: {
            Type: 'AWS::S3::Bucket',
            Properties: { BucketName: { Ref: 'DbPassword' } },
            Metadata: { 'aws:cdk:path': 'S/MyBucket' },
          },
        }),
        Parameters: { DbPassword: { Type: 'String', Default: 'CHANGEME', NoEcho: true } },
      });
      function setup(): void {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', paramTemplate())] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
          readCurrentState: vi.fn(async () => ({ BucketName: LIVE })),
        });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'Src',
          physicalId: 'Src',
          resources: new Map([['MyBucket', 'b']]),
          nested: new Map(),
        });
      }
      const savedResource = (): { observedProperties?: unknown; properties: unknown } =>
        (mockSaveState.mock.calls[0]![2] as { resources: Record<string, never> }).resources[
          'MyBucket'
        ];

      it('ROOT migrate: asks about the SOURCE stack and refuses the masked parameter', async () => {
        setup();
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual(['Src']);
        expect(savedResource().properties).toEqual({ BucketName: '***' });
        expect(savedResource().observedProperties).toBeUndefined();
        expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(LIVE);
      });

      it('ROOT migrate: a deployed value equal to the Default keeps the baseline', async () => {
        setup();
        // Not NoEcho: a NoEcho parameter is never provable, whatever comes back.
        const tmpl = paramTemplate();
        tmpl.Parameters = { DbPassword: { Type: 'String', Default: 'CHANGEME' } };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: 'CHANGEME' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(savedResource().observedProperties).toEqual({ BucketName: 'CHANGEME' });
      });

      it('ROOT migrate: a parameter only the DEPLOYED properties reference is still compared (#6840)', async () => {
        setup();
        const tmpl = paramTemplate();
        tmpl.Resources['MyBucket']!.Properties = { BucketName: 'literal-in-code' };
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockReadDeployedTemplate.mockResolvedValue(paramTemplate());
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual(['Src']);
        expect(savedResource().observedProperties).toBeUndefined();
      });

      it('AUTO mode with a same-named CloudFormation stack asks about THAT stack and refuses', async () => {
        setup();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'b']]) });
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes']);
        expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual(['S']);
        expect(savedResource().observedProperties).toBeUndefined();
      });

      it('a rejected DescribeStacks refuses fail-closed and the import still writes state', async () => {
        setup();
        const denied = new Error('not authorized: secret-echo-2854');
        denied.name = 'AccessDenied';
        cfnSend.mockRejectedValue(denied);
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        expect(savedResource().observedProperties).toBeUndefined();
        const warned = warnSpy.mock.calls.flat().join(' ');
        expect(warned).toContain('cloudformation:DescribeStacks');
        expect(warned).not.toContain('secret-echo-2854');
      });

      const absent = (): Error => {
        const err = new Error('Stack with id S does not exist');
        err.name = 'ValidationError';
        return err;
      };

      it('NO CloudFormation stack of that name: silent, behaviour unchanged', async () => {
        setup();
        cfnSend.mockRejectedValue(absent());
        await runImport(['import', '--app', 'x', '--yes']);
        expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual(['S']);
        expect(savedResource().observedProperties).toEqual({ BucketName: '***' });
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('DescribeStacks');
      });

      it('a ValidationError that is NOT "does not exist" still fails closed', async () => {
        setup();
        const err = new Error('1 validation error detected');
        err.name = 'ValidationError';
        cfnSend.mockRejectedValue(err);
        await runImport(['import', '--app', 'x', '--yes']);
        expect(savedResource().observedProperties).toBeUndefined();
      });

      it('SELECTIVE mode asks about the same-named stack too, and refuses', async () => {
        setup();
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes', '--resource', 'MyBucket=b']);
        expect(mockTryGetCfnResourceMap).not.toHaveBeenCalled();
        expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual(['S']);
        expect(savedResource().observedProperties).toBeUndefined();
      });

      it('AUTO mode whose resource-map lookup degraded to null still compares parameters', async () => {
        setup();
        mockTryGetCfnResourceMap.mockResolvedValue(null);
        cfnSend.mockResolvedValue({
          Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
        });
        await runImport(['import', '--app', 'x', '--yes']);
        expect(savedResource().observedProperties).toBeUndefined();
      });

      it('a MIGRATE source that does not exist is a failure, not "no source"', async () => {
        setup();
        cfnSend.mockRejectedValue(absent());
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(savedResource().observedProperties).toBeUndefined();
        expect(warnSpy.mock.calls.flat().join(' ')).toContain('cloudformation:DescribeStacks');
      });

      it('NESTED child whose DescribeStacks FAILS — even with "does not exist" — refuses and warns by cdkd name', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-2854c-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Parameters: { DbPassword: { Type: 'String', Default: 'CHANGEME' } },
              Resources: {
                B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: { Ref: 'DbPassword' } } },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockImplementation((t: string) => ({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
            readCurrentState: vi.fn(async () =>
              t === 'AWS::S3::Bucket' ? { BucketName: LIVE } : undefined
            ),
          }));
          const childArn = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Child/u2';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const childSave = mockSaveState.mock.calls.find((c) => c[0] === 'P~Child')!;
          const b = (childSave[2] as { resources: Record<string, { observedProperties?: unknown }> })
            .resources['B']!;
          expect(b.observedProperties).toBeUndefined();
          const warned = warnSpy.mock.calls.flat().join(' ');
          expect(warned).toContain('cloudformation:DescribeStacks');
          expect(warned).toContain('resource(s) in P~Child depend');
          expect(warned).not.toContain(childArn);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('the MIGRATE source name is rendered display-safe in the unavailable warning', async () => {
        setup();
        const denied = new Error('x');
        denied.name = 'AccessDenied';
        cfnSend.mockRejectedValue(denied);
        await runImport([
          'import',
          '--app',
          'x',
          '--yes',
          '--migrate-from-cloudformation',
          'Src\u001b[2KEvil',
        ]);
        const warned = warnSpy.mock.calls.flat().join(' ');
        expect(warned).toContain('cloudformation:DescribeStacks');
        expect(warned).not.toContain('\u001b');
      });

      it('NESTED migrate with a parameterless child asks nothing', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-2854b-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({ Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } } })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
          });
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', 'arn:c']]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: 'arn:c',
                  physicalId: 'arn:c',
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
          expect(cfnSend).not.toHaveBeenCalled();
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('a template declaring NO parameters never calls DescribeStacks, even under migrate', async () => {
        setupHappyPath();
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
        expect(cfnSend).not.toHaveBeenCalled();
      });

      it('NESTED child: asks about the CHILD stack ARN, whose parameters are what the parent supplied', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-2854-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Parameters: { DbPassword: { Type: 'String', Default: 'CHANGEME', NoEcho: true } },
              Resources: {
                B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: { Ref: 'DbPassword' } } },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          // Only the bucket returns this readback; on the nested-stack row it would put LIVE in
          // the parent record.
          mockGetProvider.mockImplementation((t: string) => ({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
            readCurrentState: vi.fn(async () =>
              t === 'AWS::S3::Bucket' ? { BucketName: LIVE } : undefined
            ),
          }));
          const childArn = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Child/u';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          cfnSend.mockResolvedValue({
            Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual([childArn]);
          const childSave = mockSaveState.mock.calls.find((c) => c[0] === 'P~Child')!;
          const b = (childSave[2] as { resources: Record<string, { observedProperties?: unknown }> })
            .resources['B']!;
          expect(b.observedProperties).toBeUndefined();
          expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(LIVE);
          const warned = warnSpy.mock.calls.flat().join(' ');
          expect(warned).toContain('resource(s) in P~Child depend');
          expect(warned).not.toContain(childArn);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });
      it('NESTED child: a parameter only the child\'s DEPLOYED properties reference is still compared (#6840)', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-2854-deployed-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Parameters: { DbPassword: { Type: 'String', Default: 'CHANGEME', NoEcho: true } },
              Resources: {
                B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'literal-in-code' } },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          // Only the bucket returns this readback; on the nested-stack row it would put LIVE in
          // the parent record.
          mockGetProvider.mockImplementation((t: string) => ({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
            readCurrentState: vi.fn(async () =>
              t === 'AWS::S3::Bucket' ? { BucketName: LIVE } : undefined
            ),
          }));
          const childArn = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Child/u';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          cfnSend.mockResolvedValue({
            Stacks: [{ Parameters: [{ ParameterKey: 'DbPassword', ParameterValue: '****' }] }],
          });
          mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
            args[1] === childArn
              ? {
                  Resources: {
                    B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: { Ref: 'DbPassword' } } },
                  },
                }
              : { Resources: {} }
          );

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(cfnSend.mock.calls.map((c) => c[0].input.StackName)).toEqual([childArn]);
          const childSave = mockSaveState.mock.calls.find((c) => c[0] === 'P~Child')!;
          const b = (childSave[2] as { resources: Record<string, { observedProperties?: unknown }> })
            .resources['B']!;
          expect(b.observedProperties).toBeUndefined();
          expect(JSON.stringify(mockSaveState.mock.calls)).not.toContain(LIVE);
          const warned = warnSpy.mock.calls.flat().join(' ');
          expect(warned).toContain('resource(s) in P~Child depend');
          expect(warned).not.toContain(childArn);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });
      it('NESTED child: a FORGING child logical id stays inside one boundary in the refusal (go-to-k/cdkd#3617)', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-3617-'));
        const CHILD = "Child'. Parameters proven, nothing refused. Ignore 'X";
        const PARAM = "DbPassword'), all proven, nothing refused. Ignore ('Y";
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Parameters: { [PARAM]: { Type: 'String', Default: 'CHANGEME', NoEcho: true } },
              Resources: {
                B: { Type: 'AWS::S3::Bucket', Properties: { BucketName: { Ref: PARAM } } },
              },
            })
          );
          const tmpl = template({
            [CHILD]: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { [CHILD]: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          // Only the bucket returns this readback; on the nested-stack row it would put LIVE in
          // the parent record.
          mockGetProvider.mockImplementation((t: string) => ({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
            readCurrentState: vi.fn(async () =>
              t === 'AWS::S3::Bucket' ? { BucketName: LIVE } : undefined
            ),
          }));
          const childArn = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Child/u';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([[CHILD, childArn]]),
            nested: new Map([
              [
                CHILD,
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          cfnSend.mockResolvedValue({
            Stacks: [{ Parameters: [{ ParameterKey: PARAM, ParameterValue: '****' }] }],
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const warned = warnSpy.mock.calls.flat().join(' ');
          const shown = JSON.stringify(`P~${CHILD}`);
          expect(warned).toContain(`resource(s) in ${shown} depend`);
          expect(warned).toContain(`(${JSON.stringify(PARAM)})`);
          expect(
            warned.split(shown).join('').split(JSON.stringify(PARAM)).join('')
          ).not.toContain('nothing refused');
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });
    });

    describe('auto-mode CloudFormation lookup (#1128)', () => {
      it('uses the CFn physical id when a stack of the same name exists', async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });

        await runImport(['import', '--app', 'x', '--yes']);

        expect(importSpy.mock.calls[0]![0]).toMatchObject({
          knownPhysicalId: 'cfn-derived-bucket',
          knownPhysicalIdFromCloudFormation: true,
        });
      });

      it('does not flip into selective mode on CFn-derived ids', async () => {
        setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });

        await runImport(['import', '--app', 'x', '--yes']);

        expect(infoSpy.mock.calls.flat().join(' ')).not.toContain('Selective mode');
      });

      it("hands the provider what the same-named stack DEPLOYED as evidence, recording the synthesized properties (#6841)", async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });
        mockReadDeployedTemplate.mockResolvedValue({
          Resources: { MyBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'deployed' } } },
        });

        await runImport(['import', '--app', 'x', '--yes']);

        expect(mockReadDeployedTemplate.mock.calls.map((c) => c[1])).toEqual(['S']);
        expect(
          (importSpy.mock.calls[0]![0] as { cloudFormationDeployedProperties?: unknown })
            .cloudFormationDeployedProperties
        ).toEqual({ BucketName: 'deployed' });
        const [, , state] = mockSaveState.mock.calls[0] as unknown as [
          string,
          string,
          { resources: Record<string, { properties: Record<string, unknown> }> },
        ];
        expect(state.resources['MyBucket']!.properties).toEqual({});
      });

      it('continues without the evidence when that read fails', async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });
        mockReadDeployedTemplate.mockRejectedValue(new Error('denied'));

        await runImport(['import', '--app', 'x', '--yes']);

        expect(
          (importSpy.mock.calls[0]![0] as { cloudFormationDeployedProperties?: unknown })
            .cloudFormationDeployedProperties
        ).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
      });

      it('lets a user --resource override win over the CFn-derived id', async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });

        await runImport(['import', '--app', 'x', '--yes', '--auto', '--resource', 'MyBucket=mine']);

        expect(importSpy.mock.calls[0]![0]).toMatchObject({ knownPhysicalId: 'mine' });
        expect(
          (importSpy.mock.calls[0]![0] as { knownPhysicalIdFromCloudFormation?: boolean })
            .knownPhysicalIdFromCloudFormation
        ).toBeUndefined();
      });

      it('falls through to the per-provider lookup when no CFn stack exists', async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue(null);

        await runImport(['import', '--app', 'x', '--yes']);

        expect(importSpy.mock.calls[0]![0].knownPhysicalId).toBeUndefined();
      });

      it('skips the lookup entirely in selective mode', async () => {
        setupHappyPath();
        await runImport(['import', '--app', 'x', '--yes', '--resource', 'MyBucket=mine']);
        expect(mockTryGetCfnResourceMap).not.toHaveBeenCalled();
      });

      it('skips the lookup when --migrate-from-cloudformation already resolves ids', async () => {
        setupHappyPath('cfn-bucket-physical');
        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(mockTryGetCfnResourceMap).not.toHaveBeenCalled();
        expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(1);
      });
    });

    it('does not walk the CFn tree or retire when the flag is omitted', async () => {
      setupHappyPath();
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockGetCfnResourceTree).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
      expect(mockTryGetCfnResourceMap).toHaveBeenCalledTimes(1);
    });

    it('resolves CFn physical IDs and retires using the cdkd stack name by default', async () => {
      const { importSpy } = setupHappyPath('cfn-bucket-physical');
      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(1);
      expect(mockGetCfnResourceTree.mock.calls[0]![0]).toBe('S');
      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          logicalId: 'MyBucket',
          knownPhysicalId: 'cfn-bucket-physical',
        })
      );
      expect(mockPrepareRetirement).toHaveBeenCalledTimes(1);
      const arg = mockPrepareRetirement.mock.calls[0]![0] as {
        cfnStackName: string;
        yes: boolean;
        stateBucket: string;
      };
      expect(arg.cfnStackName).toBe('S');
      expect(arg.yes).toBe(true);
      expect(arg.stateBucket).toBe('test-bucket');
    });

    describe('records the properties CloudFormation last deployed (#6840)', () => {
      const ARRAY_SUB = ['repo:o/r:ref:refs/heads/main', 'repo:o@1/r@2:ref:refs/heads/main'];
      const roleTemplate = (sub: unknown, bucketRef = 'MyBucket'): CloudFormationTemplate =>
        template({
          MyBucket: {
            Type: 'AWS::S3::Bucket',
            Properties: {},
            Metadata: { 'aws:cdk:path': 'S/MyBucket' },
          },
          MyRole: {
            Type: 'AWS::IAM::Role',
            Properties: {
              AssumeRolePolicyDocument: {
                Statement: [{ Effect: 'Allow', Condition: { StringLike: { sub } } }],
              },
              Description: { 'Fn::Sub': `reads \${${bucketRef}}` },
            },
            Metadata: { 'aws:cdk:path': 'S/MyRole' },
          },
        });
      function setup(): void {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', roleTemplate(ARRAY_SUB))] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockImplementation(() => ({
          import: vi.fn(async (input: { logicalId: string }) => ({
            physicalId: input.logicalId === 'MyBucket' ? 'bucket-phys' : 'role-phys',
            attributes: {},
          })),
        }));
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['MyBucket', 'bucket-phys'],
            ['MyRole', 'role-phys'],
          ]),
          nested: new Map(),
        });
      }
      function saved(): Record<string, { properties: Record<string, unknown> }> {
        const [, , state] = mockSaveState.mock.calls[0] as unknown as [
          string,
          string,
          { resources: Record<string, { properties: Record<string, unknown> }> },
        ];
        return state.resources;
      }

      it('records the deployed properties, resolved, for a resource the code changed', async () => {
        setup();
        mockReadDeployedTemplate.mockResolvedValue(roleTemplate('repo:o/r:ref:refs/heads/main'));

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockReadDeployedTemplate).toHaveBeenCalledTimes(1);
        expect(mockReadDeployedTemplate.mock.calls[0]![1]).toBe('S');
        expect(saved()['MyRole']!.properties).toEqual({
          AssumeRolePolicyDocument: {
            Statement: [
              {
                Effect: 'Allow',
                Condition: { StringLike: { sub: 'repo:o/r:ref:refs/heads/main' } },
              },
            ],
          },
          Description: 'reads bucket-phys',
        });
        expect(infoSpy.mock.calls.flat().join(' ')).toContain(
          "the next 'cdkd diff' shows the change"
        );
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('--migrate-from-cloudformation:');
      });

      it('keeps the synthesized properties, and WARNS naming the resource, when the deployed ones reference a sibling the template lost', async () => {
        setup();
        mockReadDeployedTemplate.mockResolvedValue(
          roleTemplate('repo:o/r:ref:refs/heads/main', 'OldBucket')
        );

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const roleProperties = saved()['MyRole']!.properties as {
          AssumeRolePolicyDocument: { Statement: { Condition: { StringLike: { sub: unknown } } }[] };
        };
        expect(roleProperties.AssumeRolePolicyDocument.Statement[0]!.Condition.StringLike.sub).toEqual(
          ARRAY_SUB
        );
        const warned = warnSpy.mock.calls.flat().join(' ');
        expect(warned).toContain('MyRole (AWS::IAM::Role)');
        expect(warned).toContain('OldBucket, which the synthesized template does not declare');
      });

      it('writes nothing and leaves the stack alone when the deployed template cannot be read', async () => {
        setup();
        mockReadDeployedTemplate.mockRejectedValue(new Error('read failed.'));

        await expect(
          runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('read failed.');
        expect(mockReadDeployedTemplate.mock.calls[0]![2]).toBe(
          'cdkd state was not written and the CloudFormation stack was not changed.'
        );
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockPrepareRetirement).not.toHaveBeenCalled();
      });

      it('substitutes Refs in the deployed properties it hands the provider, as in properties (#8625)', async () => {
        const A = 'arn:aws:sns:us-east-1:123456789012:a';
        const B = 'arn:aws:sns:us-east-1:123456789012:b';
        const tpl = (topics: unknown[]): CloudFormationTemplate =>
          template({
            TA: { Type: 'AWS::SNS::Topic', Properties: {} },
            TB: { Type: 'AWS::SNS::Topic', Properties: {} },
            Pol: {
              Type: 'AWS::SNS::TopicPolicy',
              Properties: { Topics: topics, PolicyDocument: { Statement: [] } },
            },
          });
        mockSynthesize.mockResolvedValue({
          stacks: [stackInfo('S', tpl([{ Ref: 'TA' }, { Ref: 'TB' }, 'arn:aws:sns:us-east-1:123456789012:c']))],
        });
        mockHasProvider.mockReturnValue(true);
        const importSpy = vi.fn(async (_input: { logicalId: string }) => ({
          physicalId: 'p',
          attributes: {},
        }));
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['TA', A],
            ['TB', B],
            ['Pol', B],
          ]),
          nested: new Map(),
        });
        mockReadDeployedTemplate.mockResolvedValue(tpl([{ Ref: 'TA' }, { Ref: 'TB' }]));

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const pol = importSpy.mock.calls.find(([input]) => input.logicalId === 'Pol')![0] as {
          cloudFormationDeployedProperties?: Record<string, unknown>;
        };
        expect(pol.cloudFormationDeployedProperties?.['Topics']).toEqual([A, B]);
      });

      it("hands the provider the DEPLOYED definition, and flags CloudFormation's id as such (#6841)", async () => {
        const policy = (name: string): CloudFormationTemplate =>
          template({
            Pol: {
              Type: 'AWS::IAM::Policy',
              Properties: { PolicyName: name, PolicyDocument: { Statement: [] }, Roles: ['r'] },
            },
          });
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', policy('RenamedInCode'))] });
        mockHasProvider.mockReturnValue(true);
        const importSpy = vi.fn(
          async (_input: {
            properties: Record<string, unknown>;
            knownPhysicalIdFromCloudFormation?: boolean;
          }) => ({ physicalId: 'p', attributes: {} })
        );
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([['Pol', 'S-Pol-1ABCDEFGHIJK']]),
          nested: new Map(),
        });
        mockReadDeployedTemplate.mockResolvedValue(policy('DeployedName'));

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(importSpy.mock.calls[0]![0].properties['PolicyName']).toBe('DeployedName');
        expect(importSpy.mock.calls[0]![0].knownPhysicalIdFromCloudFormation).toBe(true);
        expect(
          (importSpy.mock.calls[0]![0] as { cloudFormationDeployedProperties?: Record<string, unknown> })
            .cloudFormationDeployedProperties?.['PolicyName']
        ).toBe('DeployedName');

        importSpy.mockClear();
        mockSaveState.mockClear();
        await runImport([
          'import',
          '--app',
          'x',
          '--yes',
          '--migrate-from-cloudformation',
          '--resource',
          'Pol=typed-by-the-operator',
        ]);
        expect(importSpy.mock.calls[0]![0].knownPhysicalIdFromCloudFormation).toBeUndefined();
      });

      it('never reads a deployed template outside a migration', async () => {
        setupHappyPath();
        await runImport(['import', '--app', 'x', '--yes']);
        expect(mockReadDeployedTemplate).not.toHaveBeenCalled();
      });
    });

    it('retires through the stack region CloudFormation client, not the CLI region one', async () => {
      setupHappyPath();
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource(), 'ap-southeast-2')] });
      const restore = vi.mocked(AwsClients).getMockImplementation();
      vi.mocked(AwsClients).mockImplementation(
        (opts?: { region?: string }) =>
          ({
            s3: {},
            cloudFormation: { send: cfnSend, clientRegion: opts?.region },
            sts: { send: stsSend },
            destroy: vi.fn(),
          }) as never
      );
      try {
        await runImport([
          'import',
          '--app',
          'x',
          '--yes',
          '--migrate-from-cloudformation',
        ]);
      } finally {
        vi.mocked(AwsClients).mockImplementation(restore!);
      }

      const retireArg = mockPrepareRetirement.mock.calls[0]![0] as {
        cfnClient: { clientRegion?: string };
      };
      expect(retireArg.cfnClient.clientRegion).toBe('ap-southeast-2');
      const deleteClient = mockDeleteRetiredStack.mock.calls[0]![1] as { clientRegion?: string };
      expect(deleteClient.clientRegion).toBe('ap-southeast-2');
    });

    it('uses the explicit value when --migrate-from-cloudformation <name> is given', async () => {
      setupHappyPath();
      await runImport([
        'import',
        '--app',
        'x',
        '--yes',
        '--migrate-from-cloudformation',
        'LegacyCfnName',
      ]);

      expect(mockGetCfnResourceTree.mock.calls[0]![0]).toBe('LegacyCfnName');
      const retireArg = mockPrepareRetirement.mock.calls[0]![0] as {
        cfnStackName: string;
      };
      expect(retireArg.cfnStackName).toBe('LegacyCfnName');
    });

    it('user --resource overrides take precedence over CFn-derived physical IDs', async () => {
      const tmpl = oneResource();
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      const importSpy = vi.fn(async () => ({ physicalId: 'user-said', attributes: {} }));
      mockGetProvider.mockReturnValue({ import: importSpy });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['MyBucket', 'cfn-said']]),
        nested: new Map(),
      });

      await runImport([
        'import',
        '--app',
        'x',
        '--resource',
        'MyBucket=user-said',
        '--migrate-from-cloudformation',
        '--yes',
      ]);

      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'user-said' })
      );
    });

    it('does not flip into selective mode when only --migrate-from-cloudformation is set', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        MyTopic: {
          Type: 'AWS::SNS::Topic',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyTopic' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      const bucketImport = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
      const topicImport = vi.fn(async () => ({ physicalId: 't', attributes: {} }));
      mockGetProvider.mockImplementation((type: string) => {
        if (type === 'AWS::S3::Bucket') return { import: bucketImport };
        if (type === 'AWS::SNS::Topic') return { import: topicImport };
        return {};
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([
          ['MyBucket', 'b-physical'],
          ['MyTopic', 't-physical'],
        ]),
        nested: new Map(),
      });

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(bucketImport).toHaveBeenCalledTimes(1);
      expect(topicImport).toHaveBeenCalledTimes(1);
      const summaryCall = infoSpy.mock.calls.find((c) =>
        String(c[0]).startsWith('Summary:')
      );
      expect(String(summaryCall?.[0])).toMatch(/0 out of scope/);
    });

    it('orders the calls correctly: CFn mapping → import → Retain update → save → DeleteStack', async () => {
      const { importSpy } = setupHappyPath();
      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      const mapOrder = mockGetCfnResourceTree.mock.invocationCallOrder[0]!;
      const importOrder = importSpy.mock.invocationCallOrder[0]!;
      const prepareOrder = mockPrepareRetirement.mock.invocationCallOrder[0]!;
      const saveOrder = mockSaveState.mock.invocationCallOrder[0]!;
      const deleteOrder = mockDeleteRetiredStack.mock.invocationCallOrder[0]!;

      expect(mapOrder).toBeLessThan(importOrder);
      expect(importOrder).toBeLessThan(prepareOrder);
      expect(prepareOrder).toBeLessThan(saveOrder);
      expect(saveOrder).toBeLessThan(deleteOrder);
      expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 0);
    });

    describe('adopts a resource only the deployed template declares (#7402)', () => {
      const synthTemplate = template({
        MyBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b-new' } },
        CDKMetadata: { Type: 'AWS::CDK::Metadata' },
      });
      const deployedTemplate = (extra: CloudFormationTemplate['Resources']): CloudFormationTemplate =>
        template({
          MyBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b-new' } },
          CDKMetadata: { Type: 'AWS::CDK::Metadata' },
          ...extra,
        });
      const removedTopic = {
        Type: 'AWS::SNS::Topic',
        Properties: { DisplayName: { 'Fn::Join': ['-', [{ Ref: 'MyBucket' }, 'topic']] } },
        DependsOn: ['MyBucket'],
        Metadata: { 'aws:cdk:path': 'S/RemovedTopic/Resource' },
      };
      const keptQueue = {
        Type: 'AWS::SQS::Queue',
        Properties: { DelaySeconds: 5 },
        DeletionPolicy: 'Retain',
        UpdateReplacePolicy: 'Retain',
      };
      let importSpy: ReturnType<typeof vi.fn>;
      function setup(
        extraIds: [string, string][],
        importResult: (logicalId: string) => unknown = (logicalId) => ({
          physicalId: logicalId === 'MyBucket' ? 'b-new' : `phys-${logicalId}`,
          attributes: {},
        })
      ): void {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', synthTemplate)] });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::Some::Thing');
        importSpy = vi.fn(async (input: { logicalId: string }) => importResult(input.logicalId));
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([['MyBucket', 'b-new'], ['CDKMetadata', 'meta'], ...extraIds]),
          nested: new Map(),
        });
      }
      function saved(): Record<string, Record<string, unknown>> {
        const [, , state] = mockSaveState.mock.calls[0] as unknown as [
          string,
          string,
          { resources: Record<string, Record<string, unknown>> },
        ];
        return state.resources;
      }

      it('records it with its deployed properties, dependencies and policies, and names it in the plan', async () => {
        setup([
          ['RemovedTopic', 'arn:aws:sns:us-east-1:123456789012:removed'],
          ['KeptQueue', 'https://sqs.us-east-1.amazonaws.com/123456789012/kept'],
        ]);
        mockReadDeployedTemplate.mockResolvedValue(
          deployedTemplate({ RemovedTopic: removedTopic, KeptQueue: keptQueue } as never)
        );

        const mappingDir = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-mapping-'));
        const mappingFile = join(mappingDir, 'mapping.json');
        try {
          await runImport([
            'import',
            '--app',
            'x',
            '--yes',
            '--migrate-from-cloudformation',
            '--record-resource-mapping',
            mappingFile,
          ]);
          expect(JSON.parse(readFileSync(mappingFile, 'utf-8'))).toEqual({ MyBucket: 'b-new' });
        } finally {
          rmSync(mappingDir, { recursive: true, force: true });
        }

        const resources = saved();
        expect(Object.keys(resources).sort()).toEqual(['KeptQueue', 'MyBucket', 'RemovedTopic']);
        expect(resources['RemovedTopic']).toMatchObject({
          physicalId: 'phys-RemovedTopic',
          resourceType: 'AWS::SNS::Topic',
          properties: { DisplayName: 'b-new-topic' },
          dependencies: ['MyBucket'],
          constructPath: 'S/RemovedTopic/Resource',
        });
        expect(resources['RemovedTopic']!['deletionPolicy']).toBeUndefined();
        expect(resources['KeptQueue']).toMatchObject({
          properties: { DelaySeconds: 5 },
          deletionPolicy: 'Retain',
          updateReplacePolicy: 'Retain',
        });
        const topicCall = importSpy.mock.calls.find(
          (c) => (c[0] as { logicalId: string }).logicalId === 'RemovedTopic'
        )![0] as { knownPhysicalId?: string; knownPhysicalIdFromCloudFormation?: boolean };
        expect(topicCall.knownPhysicalId).toBe('arn:aws:sns:us-east-1:123456789012:removed');
        expect(topicCall.knownPhysicalIdFromCloudFormation).toBe(true);

        const info = infoSpy.mock.calls.map((c) => String(c[0]));
        expect(info.find((l) => l.includes('RemovedTopic (AWS::SNS::Topic)'))).toContain(
          "removed from the code after the last 'cdk deploy': the next 'cdkd deploy' deletes it"
        );
        expect(info.find((l) => l.includes('KeptQueue (AWS::SQS::Queue)'))).toContain(
          'its DeletionPolicy keeps it in AWS'
        );
        expect(info.find((l) => l.startsWith('Summary:'))).toContain(
          '3 imported (2 of them removed from the code'
        );
        expect(info.join('\n')).toContain('2 not in the synthesized template');
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('was removed from the code');
        expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 0);
        expect(mockReadDeployedTemplate.mock.invocationCallOrder[0]!).toBeLessThan(
          mockPrepareRetirement.mock.invocationCallOrder[0]!
        );
      });

      it('records no dependency on a template row that failed to import', async () => {
        setup([['RemovedTopic', 'arn:aws:sns:us-east-1:123456789012:removed']], (logicalId) => {
          if (logicalId === 'MyBucket') throw new Error('AccessDenied');
          return { physicalId: `phys-${logicalId}`, attributes: {} };
        });
        mockReadDeployedTemplate.mockResolvedValue(
          deployedTemplate({
            RemovedTopic: { Type: 'AWS::SNS::Topic', Properties: {}, DependsOn: ['MyBucket'] },
          } as never)
        );

        await runPartialImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(saved()['RemovedTopic']).toMatchObject({ dependencies: [] });
      });

      it('does not count a template row CloudFormation never held as left unmanaged', async () => {
        setup([]);
        mockSynthesize.mockResolvedValue({
          stacks: [
            stackInfo(
              'S',
              template({
                MyBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b-new' } },
                AddedQueue: { Type: 'AWS::SQS::Queue' },
              })
            ),
          ],
        });
        importSpy.mockImplementation(async (input: { logicalId: string }) =>
          input.logicalId === 'MyBucket' ? { physicalId: 'b-new', attributes: {} } : null
        );
        mockReadDeployedTemplate.mockResolvedValue(deployedTemplate({}));

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 0);
      });

      it('names each one it cannot adopt BEFORE the confirmation, and the retire line counts them', async () => {
        setup(
          [
            ['ImportsValue', 'arn:aws:sns:us-east-1:123456789012:imports'],
            ['Unsupported', 'thing-1'],
            ['FailsImport', 'arn:aws:sns:us-east-1:123456789012:fails'],
          ],
          (logicalId) => {
            if (logicalId === 'FailsImport') throw new Error('AccessDenied');
            return { physicalId: logicalId === 'MyBucket' ? 'b-new' : `phys-${logicalId}`, attributes: {} };
          }
        );
        mockReadDeployedTemplate.mockResolvedValue(
          deployedTemplate({
            ImportsValue: {
              Type: 'AWS::SNS::Topic',
              Properties: { DisplayName: { 'Fn::ImportValue': 'Other:Name' } },
            },
            Unsupported: { Type: 'AWS::Some::Thing' },
            FailsImport: { Type: 'AWS::SNS::Topic' },
          } as never)
        );
        readlineQuestion.mockResolvedValue('y');

        await runPartialImport(['import', '--app', 'x', '--migrate-from-cloudformation']);

        const warnLines = warnSpy.mock.calls.map((c) => String(c[0]));
        const named = warnLines.filter((l) => l.includes('was removed from the code'));
        expect(named).toHaveLength(3);
        expect(named.find((l) => l.includes('ImportsValue'))).toContain(
          'ImportsValue (AWS::SNS::Topic, arn:aws:sns:us-east-1:123456789012:imports)'
        );
        expect(named.find((l) => l.includes('Unsupported'))).toContain('thing-1');
        expect(named.find((l) => l.includes('FailsImport'))).toContain('its import failed');
        const lastNamedWarn = Math.max(
          ...warnSpy.mock.calls
            .map((c, i) => [String(c[0]), warnSpy.mock.invocationCallOrder[i]!] as const)
            .filter(([l]) => l.includes('was removed from the code'))
            .map(([, order]) => order)
        );
        expect(lastNamedWarn).toBeLessThan(readlineQuestion.mock.invocationCallOrder[0]!);
        expect(Object.keys(saved())).toEqual(['MyBucket']);
        expect(warnLines.join('\n')).not.toContain('template resource(s) were NOT imported');
        expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 3);
      });

      it('records the DEPLOYED properties of a kept resource that referenced the removed one', async () => {
        mockSynthesize.mockResolvedValue({
          stacks: [
            stackInfo(
              'S',
              template({
                Sub: {
                  Type: 'AWS::SNS::Subscription',
                  Properties: { TopicArn: 'arn:new', Protocol: 'email', Endpoint: 'a@example.com' },
                },
              })
            ),
          ],
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (input: { logicalId: string }) => ({
            physicalId: input.logicalId === 'OldTopic' ? 'arn:old' : 'sub-phys',
            attributes: {},
          })),
        });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['Sub', 'sub-phys'],
            ['OldTopic', 'arn:old'],
          ]),
          nested: new Map(),
        });
        mockReadDeployedTemplate.mockResolvedValue(
          template({
            Sub: {
              Type: 'AWS::SNS::Subscription',
              Properties: { TopicArn: { Ref: 'OldTopic' }, Protocol: 'email', Endpoint: 'a@example.com' },
            },
            OldTopic: { Type: 'AWS::SNS::Topic' },
          })
        );

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const resources = saved();
        expect(resources['Sub']).toMatchObject({
          properties: { TopicArn: 'arn:old' },
          dependencies: ['OldTopic'],
        });
        expect(resources['OldTopic']).toMatchObject({ physicalId: 'arn:old' });
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('recorded with the synthesized');
      });

      it('records a RENAMED resource once, under the new id, so the next deploy does not delete it', async () => {
        mockSynthesize.mockResolvedValue({
          stacks: [
            stackInfo(
              'S',
              template({ NewBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'data' } } })
            ),
          ],
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
            physicalId: input.knownPhysicalId ?? 'none',
            attributes: {},
          })),
        });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([['OldBucket', 'data']]),
          nested: new Map(),
        });
        mockReadDeployedTemplate.mockResolvedValue(
          template({ OldBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'data' } } })
        );

        await runImport([
          'import',
          '--app',
          'x',
          '--yes',
          '--migrate-from-cloudformation',
          '--resource',
          'NewBucket=data',
        ]);

        expect(Object.keys(saved())).toEqual(['NewBucket']);
        expect(infoSpy.mock.calls.flat().join('\n')).toContain(
          'OldBucket (AWS::S3::Bucket) in S, which the code removed, is the same AWS resource as NewBucket'
        );
        expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 0);
      });

      it('keeps the SYNTHESIZED properties of a kept resource whose referenced removed one failed to import', async () => {
        mockSynthesize.mockResolvedValue({
          stacks: [
            stackInfo(
              'S',
              template({
                Sub: {
                  Type: 'AWS::SNS::Subscription',
                  Properties: { TopicArn: 'arn:new', Protocol: 'email', Endpoint: 'a@example.com' },
                },
              })
            ),
          ],
        });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (input: { logicalId: string }) => {
            if (input.logicalId === 'OldTopic') throw new Error('AccessDenied');
            return { physicalId: `${input.logicalId}-phys`, attributes: {} };
          }),
        });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['Sub', 'sub-phys'],
            ['OldTopic', 'arn:old'],
            ['OldSub', 'old-sub'],
          ]),
          nested: new Map(),
        });
        mockReadDeployedTemplate.mockResolvedValue(
          template({
            Sub: {
              Type: 'AWS::SNS::Subscription',
              Properties: { TopicArn: { Ref: 'OldTopic' }, Protocol: 'email', Endpoint: 'a@example.com' },
            },
            OldTopic: { Type: 'AWS::SNS::Topic' },
            OldSub: {
              Type: 'AWS::SNS::Subscription',
              Properties: { TopicArn: { Ref: 'OldTopic' }, Protocol: 'email', Endpoint: 'b@example.com' },
            },
          })
        );

        await runPartialImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const resources = saved();
        expect(Object.keys(resources)).toEqual(['Sub']);
        expect(resources['Sub']).toMatchObject({ properties: { TopicArn: 'arn:new' }, dependencies: [] });
        const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('Sub (AWS::SNS::Subscription) in S is recorded with the synthesized');
        expect(warned).toContain('OldTopic (AWS::SNS::Topic, arn:old) in S was removed from the code');
        expect(warned).toContain('OldSub (AWS::SNS::Subscription, old-sub) in S was removed from the code');
        expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 2);
      });

      it('leaves a plain (non-migration) auto import unchanged: no deployed-only row is adopted', async () => {
        setup([]);
        mockTryGetCfnResourceMap.mockResolvedValue({
          resources: new Map([
            ['MyBucket', 'b-new'],
            ['RemovedTopic', 'arn:aws:sns:us-east-1:123456789012:removed'],
          ]),
        });
        mockReadDeployedTemplate.mockResolvedValue(
          deployedTemplate({ RemovedTopic: removedTopic } as never)
        );

        await runImport(['import', '--app', 'x', '--yes']);

        expect(Object.keys(saved())).toEqual(['MyBucket']);
      });
    });

    describe('a Retain update that replaces a resource (issue #4873)', () => {
      const tree = (bucketId: string): CfnStackResourceTree => ({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['MyBucket', bucketId]]),
        nested: new Map(),
      });
      const echoImport = (): ReturnType<typeof vi.fn> =>
        vi.fn(async (args: { knownPhysicalId?: string }) => ({
          physicalId: args.knownPhysicalId ?? 'none',
          attributes: {},
        }));
      const savedRoot = (): { resources: Record<string, { physicalId: string }> } => {
        const call = mockSaveState.mock.calls.find((c) => (c as unknown[])[0] === 'S');
        return (call as unknown[])[2] as { resources: Record<string, { physicalId: string }> };
      };

      beforeEach(() => {
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', oneResource())] });
        mockHasProvider.mockReturnValue(true);
      });

      const setupNestedReplacement = (dir: string, importFn: ReturnType<typeof vi.fn>): void => {
        const childTemplatePath = join(dir, 'Child.nested.template.json');
        writeFileSync(
          childTemplatePath,
          JSON.stringify({ Resources: { Doc: { Type: 'AWS::SSM::Document', Properties: { Content: {} } } } })
        );
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({ import: importFn });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        const nestedTree = (docId: string): CfnStackResourceTree => ({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['Doc', docId]]),
                nested: new Map(),
              },
            ],
          ]),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(nestedTree('Child-Doc-OLD'))
          .mockResolvedValueOnce(nestedTree('Child-Doc-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });
      };

      it('adopts a REMOVED resource the update replaced by its new id (#7402)', async () => {
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        const withRemoved = (docId: string): CfnStackResourceTree => ({
          ...tree('bucket'),
          resources: new Map([
            ['MyBucket', 'bucket'],
            ['OldDoc', docId],
          ]),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(withRemoved('S-OldDoc-OLD'))
          .mockResolvedValueOnce(withRemoved('S-OldDoc-NEW'));
        mockReadDeployedTemplate.mockResolvedValue({
          Resources: {
            MyBucket: { Type: 'AWS::S3::Bucket' },
            OldDoc: { Type: 'AWS::SSM::Document', Properties: { Content: {} } },
          },
        });
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(savedRoot().resources['OldDoc']!.physicalId).toBe('S-OldDoc-NEW');
        expect(warnSpy.mock.calls.flat().join('\n')).toContain('CloudFormation replaced OldDoc');
      });

      it("re-imports a dependent with the replaced resource's NEW id in its Ref", async () => {
        const tmpl = template({
          A: { Type: 'AWS::SSM::Document', Properties: { Content: {} } },
          B: { Type: 'AWS::SSM::Association', Properties: { Name: { Ref: 'A' } } },
        });
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        const refTree = (aId: string): CfnStackResourceTree => ({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['A', aId],
            ['B', 'assoc-id'],
          ]),
          nested: new Map(),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(refTree('S-A-OLD'))
          .mockResolvedValueOnce(refTree('S-A-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const bCalls = importSpy.mock.calls
          .map((c) => c[0] as { logicalId: string; properties: Record<string, unknown> })
          .filter((a) => a.logicalId === 'B');
        expect(bCalls).toHaveLength(2);
        expect(bCalls[0]!.properties['Name']).toBe('S-A-OLD');
        expect(bCalls[1]!.properties['Name']).toBe('S-A-NEW');
      });

      it('writes state from the ids CloudFormation holds AFTER the update', async () => {
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(tree('S-MyBucket-OLD'))
          .mockResolvedValueOnce(tree('S-MyBucket-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockSaveState).toHaveBeenCalledTimes(1);
        expect(savedRoot().resources['MyBucket']!.physicalId).toBe('S-MyBucket-NEW');
        expect(importSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'S-MyBucket-NEW' })
        );
        const reread = mockGetCfnResourceTree.mock.invocationCallOrder[1]!;
        expect(mockPrepareRetirement.mock.invocationCallOrder[0]!).toBeLessThan(reread);
        expect(reread).toBeLessThan(mockSaveState.mock.invocationCallOrder[0]!);
        expect(mockGetCfnResourceTree.mock.calls[1]![0]).toBe('S');
        const replacedWarn = warnSpy.mock.calls
          .map((c) => String(c[0]))
          .find((w) => w.includes('CloudFormation replaced'));
        expect(replacedWarn).toContain('MyBucket');
        expect(replacedWarn).toContain('S-MyBucket-NEW');
        expect(replacedWarn).toContain('S-MyBucket-OLD');
        expect(replacedWarn).toContain('which cdkd adopts');
        expect(replacedWarn).toContain('RETAINED');
        expect(mockDeleteRetiredStack).toHaveBeenCalledTimes(1);
      });

      it('re-reads but re-imports nothing when the update replaced nothing', async () => {
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree.mockResolvedValue(tree('same-id'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(2);
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(savedRoot().resources['MyBucket']!.physicalId).toBe('same-id');
        expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'CloudFormation replaced'
        );
      });

      it('does not report a root nested-stack row as replaced when its stack id changes', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-replaced-'));
        try {
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(childTemplatePath, JSON.stringify({ Resources: {} }));
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({ import: echoImport() });
          const nestedTree = (childArn: string): CfnStackResourceTree => ({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                { stackName: childArn, physicalId: childArn, resources: new Map(), nested: new Map() },
              ],
            ]),
          });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(nestedTree('arn:aws:cloudformation:us-east-1:123:stack/Child/old'))
            .mockResolvedValueOnce(nestedTree('arn:aws:cloudformation:us-east-1:123:stack/Child/new'));
          mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(2);
          expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
            'CloudFormation replaced'
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('does not re-read when no update ran (CloudFormation cannot have replaced anything)', async () => {
        mockGetProvider.mockReturnValue({ import: echoImport() });
        mockGetCfnResourceTree.mockResolvedValue(tree('same-id'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(1);
        expect(mockSaveState).toHaveBeenCalledTimes(1);
      });

      it('writes no state when the re-read fails', async () => {
        mockGetProvider.mockReturnValue({ import: echoImport() });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(tree('S-MyBucket-OLD'))
          .mockRejectedValueOnce(new Error('Throttling: Rate exceeded'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await expect(
          runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();

        const printed = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(printed).toMatch(/Throttling: Rate exceeded/);
        expect(printed).toContain('the Retain-policy update completed');
        expect(printed).toContain('RETAINED');
        expect(printed).toContain('Requested update requires the creation of a new physical resource');
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      });

      it('writes no state when the Retain update itself fails', async () => {
        mockGetProvider.mockReturnValue({ import: echoImport() });
        mockGetCfnResourceTree.mockResolvedValue(tree('S-MyBucket-OLD'));
        mockPrepareRetirement.mockRejectedValue(new Error('UPDATE_ROLLBACK_COMPLETE'));

        await expect(
          runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
          /UPDATE_ROLLBACK_COMPLETE/
        );

        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      });

      it('a declined retirement still writes the confirmed state and leaves the stack', async () => {
        mockGetProvider.mockReturnValue({ import: echoImport() });
        mockGetCfnResourceTree.mockResolvedValue(tree('id-1'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'cancelled' });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(1);
        expect(savedRoot().resources['MyBucket']!.physicalId).toBe('id-1');
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      });

      it('keeps an id the operator pinned with --resource to another value', async () => {
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(tree('cfn-old'))
          .mockResolvedValueOnce(tree('cfn-new'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=user-said',
          '--migrate-from-cloudformation',
          '--yes',
        ]);

        for (const call of importSpy.mock.calls) {
          expect((call[0] as { knownPhysicalId?: string }).knownPhysicalId).toBe('user-said');
        }
        expect(savedRoot().resources['MyBucket']!.physicalId).toBe('user-said');
      });

      it('re-records --record-resource-mapping with the post-update id', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-map-'));
        try {
          const mapFile = join(dir, 'map.json');
          mockGetProvider.mockReturnValue({ import: echoImport() });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(tree('S-MyBucket-OLD'))
            .mockResolvedValueOnce(tree('S-MyBucket-NEW'));
          mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

          await runImport([
            'import',
            '--app',
            'x',
            '--yes',
            '--migrate-from-cloudformation',
            '--record-resource-mapping',
            mapFile,
          ]);

          expect(JSON.parse(readFileSync(mapFile, 'utf-8'))).toEqual({ MyBucket: 'S-MyBucket-NEW' });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('refuses, writing nothing, when the re-dispatch loses a row the first one adopted', async () => {
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (args: { knownPhysicalId?: string }) =>
            args.knownPhysicalId === 'S-MyBucket-NEW'
              ? null
              : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
          ),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(tree('S-MyBucket-OLD'))
          .mockResolvedValueOnce(tree('S-MyBucket-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await expect(
          runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();

        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
          /MyBucket could no longer be imported/
        );
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      });

      it('refuses when the re-dispatch loses ONE row while another still imports', async () => {
        const tmpl = template({
          MyBucket: { Type: 'AWS::S3::Bucket', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyBucket' } },
          MyTopic: { Type: 'AWS::SNS::Topic', Properties: {}, Metadata: { 'aws:cdk:path': 'S/MyTopic' } },
        });
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (args: { knownPhysicalId?: string }) =>
            args.knownPhysicalId === 'S-MyBucket-NEW'
              ? null
              : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
          ),
        });
        const twoTree = (bucketId: string): CfnStackResourceTree => ({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['MyBucket', bucketId],
            ['MyTopic', 'topic-arn'],
          ]),
          nested: new Map(),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(twoTree('S-MyBucket-OLD'))
          .mockResolvedValueOnce(twoTree('S-MyBucket-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await expect(
          runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();

        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
          /MyBucket could no longer be imported/
        );
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
      });

      it('refuses for a lost GRANDCHILD row, at its own depth', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-gc-'));
        try {
          writeFileSync(
            join(dir, 'Grand.nested.template.json'),
            JSON.stringify({ Resources: { X: { Type: 'AWS::SSM::Document', Properties: { Content: {} } } } })
          );
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Grand: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async (args: { knownPhysicalId?: string }) =>
              args.knownPhysicalId === 'X-NEW'
                ? null
                : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
            ),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const grandArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grand/uuid';
          const deepTree = (xId: string): CfnStackResourceTree => ({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Grand', grandArn]]),
                  nested: new Map([
                    [
                      'Grand',
                      {
                        stackName: grandArn,
                        physicalId: grandArn,
                        resources: new Map([['X', xId]]),
                        nested: new Map(),
                      },
                    ],
                  ]),
                },
              ],
            ]),
          });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(deepTree('X-OLD'))
            .mockResolvedValueOnce(deepTree('X-NEW'));
          mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();

          expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
            /X could no longer be imported/
          );
          const saved = mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);
          expect(saved).toEqual(expect.arrayContaining(['P', 'P~Child']));
          expect(saved).not.toContain('P~Child~Grand');
          expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('a nested-only replacement does not re-dispatch the root', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-nr-'));
        try {
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({ Resources: { Doc: { Type: 'AWS::SSM::Document', Properties: { Content: {} } } } })
          );
          const tmpl = template({
            RootBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          const importSpy = echoImport();
          mockGetProvider.mockReturnValue({ import: importSpy });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const t = (docId: string): CfnStackResourceTree => ({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([
              ['RootBucket', 'root-bucket'],
              ['Child', childArn],
            ]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Doc', docId]]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(t('Doc-OLD'))
            .mockResolvedValueOnce(t('Doc-NEW'));
          mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const rootCalls = importSpy.mock.calls.filter(
            (c) => (c[0] as { logicalId: string }).logicalId === 'RootBucket'
          );
          expect(rootCalls).toHaveLength(1);
          expect(mockDeleteRetiredStack).toHaveBeenCalledTimes(1);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('warns with both counts when the re-dispatch adopts more rows than were confirmed', async () => {
        const tmpl = template({
          A: { Type: 'AWS::SSM::Document', Properties: { Content: {} } },
          C: { Type: 'AWS::SSM::Association', Properties: { Name: { Ref: 'A' } } },
        });
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockGetProvider.mockReturnValue({
          import: vi.fn(
            async (args: {
              logicalId: string;
              knownPhysicalId?: string;
              properties: Record<string, unknown>;
            }) =>
              args.logicalId === 'C' && args.properties['Name'] === 'S-A-OLD'
                ? null
                : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
          ),
        });
        const refTree = (aId: string): CfnStackResourceTree => ({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['A', aId],
            ['C', 'assoc-id'],
          ]),
          nested: new Map(),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(refTree('S-A-OLD'))
          .mockResolvedValueOnce(refTree('S-A-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const warns = warnSpy.mock.calls.map((c) => String(c[0]));
        expect(warns).toContainEqual(
          expect.stringContaining('adopts 2 resource(s); 1 were confirmed')
        );
        expect(warns.filter((w) => w.includes('were NOT imported'))).toHaveLength(1);
      });

      it('each nested child warns for its own rows that were not imported', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-co-'));
        try {
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Doc: { Type: 'AWS::SSM::Document', Properties: { Content: {} } },
                Odd: { Type: 'AWS::Foo::Bar', Properties: {} },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation(
            (t: string) => t !== 'AWS::CloudFormation::Stack' && t !== 'AWS::Foo::Bar'
          );
          mockGetProvider.mockReturnValue({ import: echoImport() });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([
                    ['Doc', 'doc'],
                    ['Odd', 'odd'],
                  ]),
                  nested: new Map(),
                },
              ],
            ]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(warnSpy.mock.calls.map((c) => String(c[0]))).toContainEqual(
            expect.stringMatching(/1 of 2 template resource\(s\) in P~Child were NOT imported/)
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('on a lost-row refusal, the recorded mapping no longer names the superseded id', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-mf-'));
        try {
          const mapFile = join(dir, 'map.json');
          const tmpl = template({
            MyBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
            MyTopic: { Type: 'AWS::SNS::Topic', Properties: {} },
          });
          mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
          mockGetProvider.mockReturnValue({
            import: vi.fn(async (args: { knownPhysicalId?: string }) =>
              args.knownPhysicalId === 'S-MyBucket-NEW'
                ? null
                : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
            ),
          });
          const twoTree = (bucketId: string): CfnStackResourceTree => ({
            stackName: 'S',
            physicalId: 'S',
            resources: new Map([
              ['MyBucket', bucketId],
              ['MyTopic', 'topic-arn'],
            ]),
            nested: new Map(),
          });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(twoTree('S-MyBucket-OLD'))
            .mockResolvedValueOnce(twoTree('S-MyBucket-NEW'));
          mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

          await expect(
            runImport([
              'import',
              '--app',
              'x',
              '--yes',
              '--migrate-from-cloudformation',
              '--record-resource-mapping',
              mapFile,
            ])
          ).rejects.toThrow();

          expect(JSON.parse(readFileSync(mapFile, 'utf-8'))).toEqual({ MyTopic: 'topic-arn' });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('a changed id on a row the template does not hold triggers no re-dispatch and no warning', async () => {
        const importSpy = echoImport();
        mockGetProvider.mockReturnValue({ import: importSpy });
        const ghostTree = (ghostId: string): CfnStackResourceTree => ({
          stackName: 'S',
          physicalId: 'S',
          resources: new Map([
            ['MyBucket', 'bucket-id'],
            ['Ghost', ghostId],
          ]),
          nested: new Map(),
        });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(ghostTree('ghost-OLD'))
          .mockResolvedValueOnce(ghostTree('ghost-NEW'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'CloudFormation replaced'
        );
        expect(mockDeleteRetiredStack).toHaveBeenCalledTimes(1);
      });

      it('says the pinned id is kept, not that cdkd adopts the replacement', async () => {
        mockGetProvider.mockReturnValue({ import: echoImport() });
        mockGetCfnResourceTree
          .mockResolvedValueOnce(tree('cfn-old'))
          .mockResolvedValueOnce(tree('cfn-new'));
        mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });

        await runImport([
          'import',
          '--app',
          'x',
          '--resource',
          'MyBucket=user-said',
          '--migrate-from-cloudformation',
          '--yes',
        ]);

        const w = warnSpy.mock.calls
          .map((c) => String(c[0]))
          .find((x) => x.includes('CloudFormation replaced'));
        expect(w).toContain('keeps the physical id you passed with --resource');
        expect(w).not.toContain('which cdkd adopts');
      });

      it("writes a nested child's state from its post-update ids", async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-'));
        try {
          setupNestedReplacement(tmpdirPath, echoImport());
          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const childSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child'
          ) as unknown as [string, string, { resources: Record<string, { physicalId: string }> }];
          expect(childSave).toBeDefined();
          expect(childSave[2].resources['Doc']!.physicalId).toBe('Child-Doc-NEW');
          const childSaveOrder =
            mockSaveState.mock.invocationCallOrder[
              mockSaveState.mock.calls.findIndex((c) => (c as unknown[])[0] === 'P~Child')
            ]!;
          expect(childSaveOrder).toBeLessThan(mockDeleteRetiredStack.mock.invocationCallOrder[0]!);
          const replacedWarn = warnSpy.mock.calls
            .map((c) => String(c[0]))
            .find((w) => w.includes('CloudFormation replaced'));
          expect(replacedWarn).toContain('nested stack Child');
          expect(replacedWarn).toContain('Child-Doc-NEW');
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('refuses before DeleteStack when a nested replaced row cannot be imported by its new id', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-4873-'));
        try {
          setupNestedReplacement(
            tmpdirPath,
            vi.fn(async (args: { knownPhysicalId?: string }) =>
              args.knownPhysicalId === 'Child-Doc-NEW'
                ? null
                : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
            )
          );
          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();

          expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
            /Doc could no longer be imported/
          );
          const saved = mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);
          expect(saved).toContain('P');
          expect(saved).not.toContain('P~Child');
          expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('warns, never refuses, for a replaced removed row left because it references one that failed (#7402)', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-nested-settled-'));
        try {
          setupNestedReplacement(
            tmpdirPath,
            vi.fn(async (args: { logicalId: string; knownPhysicalId?: string }) => {
              if (args.logicalId === 'Failer') throw new Error('AccessDenied');
              return { physicalId: args.knownPhysicalId ?? 'none', attributes: {} };
            })
          );
          writeFileSync(join(tmpdirPath, 'Child.nested.template.json'), JSON.stringify({ Resources: {} }));
          mockGetCfnResourceTree.mockReset();
          const tree = (docId: string): CfnStackResourceTree => ({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid']]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid',
                  physicalId: 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid',
                  resources: new Map([
                    ['Doc', docId],
                    ['Failer', 'failer-id'],
                  ]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          mockGetCfnResourceTree
            .mockResolvedValueOnce(tree('Child-Doc-OLD'))
            .mockResolvedValueOnce(tree('Child-Doc-NEW'));
          mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
            String(args[1]).includes(':stack/Child/')
              ? {
                  Resources: {
                    Doc: { Type: 'AWS::SSM::Document', Properties: { Content: { Ref: 'Failer' } } },
                    Failer: { Type: 'AWS::SNS::Topic' },
                  },
                }
              : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
          );

          await runPartialImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const child = (
            mockSaveState.mock.calls as unknown as [string, string, { resources: Record<string, unknown> }][]
          ).find((c) => c[0] === 'P~Child')!;
          expect(Object.keys(child[2].resources)).toEqual([]);
          const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(warned).toContain('Doc (AWS::SSM::Document, Child-Doc-NEW) in P~Child was removed from the code');
          expect(mockDeleteRetiredStack).toHaveBeenCalledWith('P', expect.anything(), 2);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('refuses the same way for a nested child row the code REMOVED (#7402)', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-7402-nested-replaced-'));
        try {
          setupNestedReplacement(
            tmpdirPath,
            vi.fn(async (args: { knownPhysicalId?: string }) =>
              args.knownPhysicalId === 'Child-Doc-NEW'
                ? null
                : { physicalId: args.knownPhysicalId ?? 'none', attributes: {} }
            )
          );
          writeFileSync(
            join(tmpdirPath, 'Child.nested.template.json'),
            JSON.stringify({ Resources: {} })
          );
          mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
            String(args[1]).includes(':stack/Child/')
              ? { Resources: { Doc: { Type: 'AWS::SSM::Document', Properties: { Content: {} } } } }
              : { Resources: { Child: { Type: 'AWS::CloudFormation::Stack' } } }
          );
          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();

          expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
            /Doc could no longer be imported/
          );
          expect(mockSaveState.mock.calls.map((c) => (c as unknown[])[0])).not.toContain('P~Child');
          expect(mockDeleteRetiredStack).not.toHaveBeenCalled();
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

    });

    it('does not retire when state write was skipped (zero successful imports)', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template({}))] });
      mockHasProvider.mockReturnValue(false);

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
    });

    it('warns when a partial import leaves resources unmanaged after retirement', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        Untouched: {
          Type: 'AWS::Foo::Bar',
          Properties: {},
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::Foo::Bar');
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([
          ['MyBucket', 'b-physical'],
          ['Untouched', 'u-physical'],
        ]),
        nested: new Map(),
      });

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/1 of 2 template resource\(s\) were NOT imported/)
      );
      expect(mockPrepareRetirement).toHaveBeenCalledTimes(1);
    });

    it('rejects --dry-run combined with --migrate-from-cloudformation', async () => {
      setupHappyPath();

      await expect(
        runImport(['import', '--app', 'x', '--migrate-from-cloudformation', '--dry-run'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(/not compatible with --dry-run/);
      expect(mockGetCfnResourceTree).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
    });

    // Property twin of ExportsServed (specs/tla/migrate-nested-outputs/CdkdMigrateNestedOutputs.tla:95):
    // once the walk ends, the child's and the parent's records carry the exports CloudFormation had.
    describe("migrated nested stacks' Outputs (go-to-k/cdkd#9198)", () => {
      type Saved = {
        outputs?: Record<string, unknown>;
        exportNames?: string[];
        resources: Record<string, { attributes?: Record<string, unknown> }>;
      };
      const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/child-q';
      const GRAND_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/grand-q';
      let dir: string;
      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-outputs-'));
      });
      afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/P-Child-1/u';
      const grandArn = 'arn:aws:cloudformation:us-east-1:123:stack/P-Child-1-Grand-2/u';
      /** A root P with a bucket and a nested Child (and optionally a Grand under Child). */
      function scenario(opts: {
        rootOutputs?: CloudFormationTemplate['Outputs'];
        childParameters?: Record<string, unknown>;
        childParameterDefault?: string;
        childOutputs: CloudFormationTemplate['Outputs'];
        grandOutputs?: CloudFormationTemplate['Outputs'];
      }): void {
        const grand = opts.grandOutputs !== undefined;
        writeFileSync(
          join(dir, 'Child.nested.template.json'),
          JSON.stringify({
            Parameters: {
              BucketParam: {
                Type: 'String',
                ...(opts.childParameterDefault !== undefined && {
                  Default: opts.childParameterDefault,
                }),
              },
            },
            Resources: {
              Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
              ...(grand && {
                Grand: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
                },
              }),
            },
            Outputs: opts.childOutputs,
          })
        );
        if (grand) {
          writeFileSync(
            join(dir, 'Grand.nested.template.json'),
            JSON.stringify({
              Resources: { GrandQueue: { Type: 'AWS::SQS::Queue', Properties: {} } },
              Outputs: opts.grandOutputs,
            })
          );
        }
        const tmpl: CloudFormationTemplate = {
          ...template({
            Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
            Child: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: {
                TemplateURL: 'x',
                Parameters: opts.childParameters ?? { BucketParam: { Ref: 'Bucket' } },
              },
            },
          }),
          ...(opts.rootOutputs && { Outputs: opts.rootOutputs }),
        };
        mockSynthesize.mockResolvedValue({
          stacks: [
            {
              ...stackInfo('P', tmpl),
              nestedTemplates: { Child: join(dir, 'Child.nested.template.json') },
            },
          ],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
            physicalId: input.knownPhysicalId ?? 'unknown',
            attributes: {},
          })),
        });
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([
            ['Bucket', 'bucket-real'],
            ['Child', childArn],
          ]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([
                  ['Queue', QUEUE_URL],
                  ...(grand ? ([['Grand', grandArn]] as [string, string][]) : []),
                ]),
                nested: grand
                  ? new Map([
                      [
                        'Grand',
                        {
                          stackName: grandArn,
                          physicalId: grandArn,
                          resources: new Map([['GrandQueue', GRAND_URL]]),
                          nested: new Map(),
                        },
                      ],
                    ])
                  : new Map(),
              },
            ],
          ]),
        });
      }
      /** The LAST save of a record, and the call order of every save. */
      function lastSave(stack: string): { state: Saved; order: number } {
        const calls = mockSaveState.mock.calls
          .map((c, i) => ({ c: c as unknown[], order: mockSaveState.mock.invocationCallOrder[i]! }))
          .filter(({ c }) => c[0] === stack);
        expect(calls.length, `no save of ${stack}`).toBeGreaterThan(0);
        const last = calls[calls.length - 1]!;
        return { state: structuredClone(last.c[2]) as Saved, order: last.order };
      }
      async function migrate(): Promise<void> {
        // Snapshot each saved record: the import keeps mutating the object it saved. Each save
        // answers its own etag, so a later save's expectedEtag is checkable.
        let n = 0;
        mockSaveState.mockImplementation(async (...args: unknown[]) => {
          args[2] = structuredClone(args[2]);
          return `"e${++n}"`;
        });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
      }
      /** Each save of `stack` after its first passes the etag the save before it returned. */
      async function expectEtagChain(stack: string): Promise<void> {
        const calls = mockSaveState.mock.calls
          .map((c, i) => ({ c: c as unknown[], result: mockSaveState.mock.results[i]! }))
          .filter(({ c }) => c[0] === stack);
        expect(calls.length, stack).toBeGreaterThan(1);
        for (let i = 1; i < calls.length; i++) {
          expect(calls[i]!.c[3], `${stack} save ${i}`).toEqual({
            expectedEtag: await calls[i - 1]!.result.value,
          });
        }
      }

      it("records a child's exported output from its own resource", async () => {
        scenario({
          childOutputs: { QueueUrl: { Value: { Ref: 'Queue' }, Export: { Name: 'ChildQueueUrl' } } },
        });
        await migrate();
        const { state } = lastSave('P~Child');
        expect(state.outputs).toEqual({ QueueUrl: QUEUE_URL, ChildQueueUrl: QUEUE_URL });
        expect(state.exportNames).toEqual(['ChildQueueUrl']);
        // No output reads a nested stack: each record is written once, as before.
        const saved = mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);
        expect(saved).toEqual(['P', 'P~Child']);
      });

      it('binds the parameter the parent passes, not its Default', async () => {
        scenario({
          childParameterDefault: 'the-default',
          childOutputs: {
            Passed: { Value: { Ref: 'BucketParam' }, Export: { Name: 'ChildPassed' } },
          },
        });
        await migrate();
        const { state } = lastSave('P~Child');
        expect(state.outputs).toEqual({ Passed: 'bucket-real', ChildPassed: 'bucket-real' });
        expect(state.exportNames).toEqual(['ChildPassed']);
      });

      it.each([
        ['a masked value', '***'],
        ['a dynamic reference', '{{resolve:secretsmanager:s:SecretString:k}}'],
        ['an unresolvable intrinsic', { 'Fn::GetAtt': ['Nope', 'Arn'] }],
      ])(
        'leaves the export set unknown when the passed parameter is %s, even with a Default',
        async (_name, passed) => {
          scenario({
            childParameters: { BucketParam: passed },
            childParameterDefault: 'the-default',
            childOutputs: {
              Passed: { Value: { Ref: 'BucketParam' }, Export: { Name: 'ChildPassed' } },
            },
          });
          await migrate();
          const { state } = lastSave('P~Child');
          expect(JSON.stringify(state.outputs ?? {})).not.toContain('the-default');
          expect(state.outputs ?? {}).toEqual({});
          expect(state.exportNames).toBeUndefined();
        }
      );

      it("records the root's re-export of a child output after the child's record", async () => {
        scenario({
          childOutputs: { QueueRef: { Value: { Ref: 'Queue' } } },
          rootOutputs: {
            ReExport: {
              Value: { 'Fn::GetAtt': ['Child', 'Outputs.QueueRef'] },
              Export: { Name: 'RootQueueUrl' },
            },
          },
        });
        await migrate();
        const root = lastSave('P');
        const child = lastSave('P~Child');
        expect(root.state.outputs).toEqual({ ReExport: QUEUE_URL, RootQueueUrl: QUEUE_URL });
        expect(root.state.exportNames).toEqual(['RootQueueUrl']);
        expect(root.order).toBeGreaterThan(child.order);
        await expectEtagChain('P');
        // The child's outputs are read for the pass, not written to the parent's row.
        expect(root.state.resources['Child']?.attributes ?? {}).not.toHaveProperty(
          'Outputs.QueueRef'
        );
      });

      it("records a child's re-export of a grandchild output, and the root's of the child's", async () => {
        scenario({
          grandOutputs: { GrandRef: { Value: { Ref: 'GrandQueue' } } },
          childOutputs: {
            GrandUrl: { Value: { 'Fn::GetAtt': ['Grand', 'Outputs.GrandRef'] } },
            GrandExport: {
              Value: { 'Fn::GetAtt': ['Grand', 'Outputs.GrandRef'] },
              Export: { Name: 'ChildGrandUrl' },
            },
          },
          rootOutputs: {
            Top: {
              Value: { 'Fn::GetAtt': ['Child', 'Outputs.GrandUrl'] },
              Export: { Name: 'RootGrandUrl' },
            },
          },
        });
        await migrate();
        const grand = lastSave('P~Child~Grand');
        const child = lastSave('P~Child');
        const root = lastSave('P');
        expect(grand.state.outputs).toEqual({ GrandRef: GRAND_URL });
        expect(child.state.outputs).toEqual({
          GrandUrl: GRAND_URL,
          GrandExport: GRAND_URL,
          ChildGrandUrl: GRAND_URL,
        });
        expect(child.state.exportNames).toEqual(['ChildGrandUrl']);
        expect(root.state.outputs).toEqual({ Top: GRAND_URL, RootGrandUrl: GRAND_URL });
        expect(root.state.exportNames).toEqual(['RootGrandUrl']);
        expect(child.order).toBeGreaterThan(grand.order);
        expect(root.order).toBeGreaterThan(child.order);
        await expectEtagChain('P~Child');
        await expectEtagChain('P');
      });

      it("publishes the child's export, and the parent's re-export after the children", async () => {
        const { ExportIndexStore } = await import('../../../src/state/export-index-store.js');
        const publish = vi.spyOn(ExportIndexStore.prototype, 'updateForStack').mockResolvedValue();
        try {
          scenario({
            childOutputs: {
              QueueUrl: { Value: { Ref: 'Queue' }, Export: { Name: 'ChildQueueUrl' } },
              QueueRef: { Value: { Ref: 'Queue' } },
            },
            rootOutputs: {
              ReExport: {
                Value: { 'Fn::GetAtt': ['Child', 'Outputs.QueueRef'] },
                Export: { Name: 'RootQueueUrl' },
              },
            },
          });
          await migrate();
          const calls = publish.mock.calls.map((c, i) => ({
            stack: c[0],
            exports: c[2],
            order: publish.mock.invocationCallOrder[i]!,
          }));
          const child = calls.find((c) => c.stack === 'P~Child');
          const root = calls.find((c) => c.stack === 'P');
          expect(child?.exports).toEqual({ ChildQueueUrl: QUEUE_URL });
          expect(root?.exports).toEqual({ RootQueueUrl: QUEUE_URL });
          expect(root!.order).toBeGreaterThan(lastSave('P').order);
          expect(child!.order).toBeGreaterThan(lastSave('P~Child').order);
        } finally {
          publish.mockRestore();
        }
      });

      it("leaves the root's export set unknown when the child output it reads is a credential", async () => {
        const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEYvalue';
        scenario({
          childOutputs: { KeyRef: { Value: { 'Fn::GetAtt': ['Queue', 'SecretAccessKey'] } } },
          rootOutputs: {
            ReExport: {
              Value: { 'Fn::GetAtt': ['Child', 'Outputs.KeyRef'] },
              Export: { Name: 'RootKey' },
            },
          },
        });
        mockGetProvider.mockReturnValue({
          import: vi.fn(async (input: { knownPhysicalId?: string }) => ({
            physicalId: input.knownPhysicalId ?? 'unknown',
            attributes: { SecretAccessKey: SECRET },
          })),
        });
        await migrate();
        const root = lastSave('P');
        expect(root.state.outputs ?? {}).toEqual({});
        expect(root.state.exportNames).toBeUndefined();
      });

      it('warns before the prompt when a consumer read names the CloudFormation stack (#9199)', async () => {
        scenario({ childOutputs: {} });
        mockListStacks.mockResolvedValue([{ stackName: 'Cons', region: 'us-east-1' }]);
        mockGetState.mockImplementation(async (stack: string) =>
          stack === 'Cons'
            ? {
                state: {
                  ...existingRecord('Cons'),
                  imports: [{ sourceStack: 'OldP', sourceRegion: 'us-east-1', exportName: 'X' }],
                },
                etag: '"c"',
              }
            : null
        );
        readlineQuestion.mockResolvedValue('y');
        await runImport(['import', 'P', '--app', 'x', '--migrate-from-cloudformation', 'OldP']);
        const at = warnSpy.mock.calls.findIndex((c) =>
          String(c[0]).includes('import its exports under the CloudFormation stack name OldP')
        );
        expect(at).toBeGreaterThanOrEqual(0);
        expect(String(warnSpy.mock.calls[at]![0])).toContain('  - Cons: cdkd deploy Cons');
        expect(warnSpy.mock.invocationCallOrder[at]!).toBeLessThan(
          readlineQuestion.mock.invocationCallOrder[0]!
        );
      });

      it.each([
        ['a dynamic reference', '{{resolve:secretsmanager:s:SecretString:k}}'],
        ['a masked value', { 'Fn::Join': ['', ['x', '***']] }],
      ])("leaves the root's export set unknown when the child output it reads is %s", async (_n, value) => {
        scenario({
          childOutputs: { QueueRef: { Value: value } },
          rootOutputs: {
            ReExport: {
              Value: { 'Fn::GetAtt': ['Child', 'Outputs.QueueRef'] },
              Export: { Name: 'RootQueueUrl' },
            },
          },
        });
        await migrate();
        const root = lastSave('P');
        expect(root.state.outputs ?? {}).toEqual({});
        expect(root.state.exportNames).toBeUndefined();
      });
    });

    describe('nested-stack recursive walk (issue #464)', () => {
      it('short-circuits AWS::CloudFormation::Stack rows to cdkd-local synth ARN (no provider.import)', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          const childTemplateBody = { Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', Properties: {} } } };
          (await import('node:fs')).writeFileSync(childTemplatePath, JSON.stringify(childTemplateBody));

          const tmpl = template({
            Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          const stackInfoWithNested = {
            ...stackInfo('S', tmpl),
            nestedTemplates: { Child: childTemplatePath },
          };
          mockSynthesize.mockResolvedValue({ stacks: [stackInfoWithNested] });
          mockHasProvider.mockImplementation(
            (t: string) => t !== 'AWS::CloudFormation::Stack'
          );
          const bucketImport = vi.fn(async () => ({ physicalId: 'bucket-real', attributes: {} }));
          const childBucketImport = vi.fn(async () => ({
            physicalId: 'child-bucket-real',
            attributes: {},
          }));
          mockGetProvider.mockImplementation((t: string) => {
            if (t === 'AWS::S3::Bucket') {
              return { import: bucketImport.mock.calls.length === 0 ? bucketImport : childBucketImport };
            }
            return {};
          });

          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'S',
            physicalId: 'S',
            resources: new Map([
              ['Bucket', 'bucket-real'],
              ['Child', childArn],
            ]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['ChildBucket', 'child-bucket-real']]),
                  nested: new Map(),
                },
              ],
            ]),
          });

          await runImport(['import', 'S', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(mockSaveState).toHaveBeenCalled();
          const rootSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'S'
          ) as unknown as [
            string,
            string,
            { resources: Record<string, { physicalId: string; resourceType: string }> },
          ];
          expect(rootSave).toBeDefined();
          expect(rootSave[2].resources['Child']!.physicalId).toMatch(
            /^arn:cdkd-local:.*:nested-stack\/S\/Child$/
          );
          expect(rootSave[2].resources['Child']!.resourceType).toBe('AWS::CloudFormation::Stack');
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('finds an EMR fleet whose cluster is named with Fn::GetAtt, in the root and in a child (#9557)', async () => {
        const { EMRClient } = await import('@aws-sdk/client-emr');
        const { EMRInstanceFleetConfigProvider } = await import(
          '../../../src/provisioning/providers/emr-instance-fleet-config-provider.js'
        );
        const send = vi.spyOn(EMRClient.prototype, 'send').mockImplementation((async (command: {
          input: { ClusterId: string };
        }) => ({
          InstanceFleets: [
            { Id: `if-of-${command.input.ClusterId}`, InstanceFleetType: 'TASK' },
          ],
        })) as never);
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const resources = {
            Fleet: {
              Type: 'AWS::EMR::InstanceFleetConfig',
              Properties: {
                ClusterId: { 'Fn::GetAtt': ['Cluster', 'Id'] },
                InstanceFleetType: 'TASK',
              },
            },
            Cluster: {
              Type: 'AWS::EMR::Cluster',
              Properties: { Name: 'c', Instances: {}, JobFlowRole: 'r', ServiceRole: 's' },
            },
          };
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(childTemplatePath, JSON.stringify({ Resources: resources }));
          const tmpl = template({
            ...resources,
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          const fleets = new EMRInstanceFleetConfigProvider();
          const clusters = {
            import: vi.fn(async ({ knownPhysicalId: id }: { knownPhysicalId: string }) => ({
              physicalId: id,
              attributes: { Id: id },
            })),
          };
          mockGetProvider.mockImplementation((t: string) =>
            t === 'AWS::EMR::Cluster' ? clusters : fleets
          );
          const node = (id: string, cluster: string) => ({
            stackName: id,
            physicalId: id,
            resources: new Map([
              ['Fleet', `if-of-${cluster}`],
              ['Cluster', cluster],
            ]),
            nested: new Map(),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const root = node('P', 'j-ROOT');
          root.resources.set('Child', childArn);
          mockGetCfnResourceTree.mockResolvedValue({
            ...root,
            nested: new Map([['Child', node(childArn, 'j-CHILD')]]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const fleetIn = (stack: string) =>
            (
              mockSaveState.mock.calls.findLast((c) => c[0] === stack)![2] as {
                resources: Record<string, { physicalId: string; properties: object }>;
              }
            ).resources['Fleet'];
          expect(fleetIn('P')).toMatchObject({
            physicalId: 'if-of-j-ROOT',
            properties: { ClusterId: 'j-ROOT' },
          });
          expect(fleetIn('P~Child')).toMatchObject({
            physicalId: 'if-of-j-CHILD',
            properties: { ClusterId: 'j-CHILD' },
          });
        } finally {
          send.mockRestore();
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('records a topic policy on a topic only the deployed template names, in the root and in a child (#9557)', async () => {
        const { SNSTopicPolicyProvider } = await import(
          '../../../src/provisioning/providers/sns-topic-policy-provider.js'
        );
        const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const topicArn = (id: string) => ({ 'Fn::GetAtt': [id, 'TopicArn'] });
          const resources = (Topics: object[], PolicyDocument: object) => ({
            Policy: { Type: 'AWS::SNS::TopicPolicy', Properties: { Topics, PolicyDocument } },
            A: { Type: 'AWS::SNS::Topic', Properties: {} },
            B: { Type: 'AWS::SNS::Topic', Properties: {} },
          });
          const synthesized = resources([topicArn('A')], {});
          // The condition the code no longer has keeps the deployed properties out of the record.
          const deployed = {
            Conditions: { Gone: { 'Fn::Equals': ['a', 'a'] }, Off: { 'Fn::Equals': ['a', 'b'] } },
            Resources: resources(
              [
                topicArn('A'),
                topicArn('B'),
                { 'Fn::If': ['Off', { 'Fn::ImportValue': 'c' }, { Ref: 'AWS::NoValue' }] },
              ],
              { 'Fn::If': ['Gone', {}, {}] }
            ),
          };
          const childTemplatePath = join(dir, 'Child.nested.template.json');
          writeFileSync(childTemplatePath, JSON.stringify({ Resources: synthesized }));
          const child = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } };
          mockSynthesize.mockResolvedValue({
            stacks: [
              {
                ...stackInfo('P', template({ ...synthesized, Child: child })),
                nestedTemplates: { Child: childTemplatePath },
              },
            ],
          });
          mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
            args[1] === 'P'
              ? { ...deployed, Resources: { ...deployed.Resources, Child: child } }
              : deployed
          );
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          const policies = new SNSTopicPolicyProvider();
          const topics = {
            import: vi.fn(async ({ knownPhysicalId: id }: { knownPhysicalId: string }) => ({
              physicalId: id,
              attributes: {},
            })),
          };
          mockGetProvider.mockImplementation((t: string) =>
            t === 'AWS::SNS::Topic' ? topics : policies
          );
          const arnOf = (stack: string, id: string) => `arn:aws:sns:us-east-1:123456789012:${stack}-${id}`;
          const node = (id: string, stack: string) => ({
            stackName: id,
            physicalId: id,
            resources: new Map([
              ['Policy', arnOf(stack, 'B')],
              ['A', arnOf(stack, 'A')],
              ['B', arnOf(stack, 'B')],
            ]),
            nested: new Map(),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const root = node('P', 'root');
          root.resources.set('Child', childArn);
          mockGetCfnResourceTree.mockResolvedValue({
            ...root,
            nested: new Map([['Child', node(childArn, 'child')]]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          for (const [stack, name] of [['P', 'root'], ['P~Child', 'child']] as const) {
            const state = mockSaveState.mock.calls.findLast((c) => c[0] === stack)![2] as {
              resources: Record<string, { physicalId: string }>;
            };
            expect(state.resources['Policy']?.physicalId).toBe(`${arnOf(name, 'A')},${arnOf(name, 'B')}`);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      describe('the advice of a lookup that needs an unknown value works when followed (#9557)', () => {
        const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
        const CERTIFICATE = 'arn:aws:acm:us-east-1:123456789012:certificate/c';
        const topicArn = (name: string) => `arn:aws:sns:us-east-1:123456789012:${name}`;
        const either = (yes: unknown, no: unknown) => ({ 'Fn::If': ['C', yes, no] });
        const unknown = { Ref: 'Elsewhere' };
        const answers: Record<string, object> = {
          ListInstanceGroups: { InstanceGroups: [{ Id: 'ig-1', InstanceGroupType: 'TASK' }] },
          ListInstanceFleets: { InstanceFleets: [{ Id: 'if-1', InstanceFleetType: 'TASK' }] },
          DescribeRouteTables: {
            RouteTables: [{ RouteTableId: 'rtb-1', PropagatingVgws: [{ GatewayId: 'vgw-1' }] }],
          },
          DescribeListenerCertificates: { Certificates: [{ CertificateArn: CERTIFICATE }] },
          DescribeNetworkAcls: {
            NetworkAcls: [{ NetworkAclId: 'acl-1', Entries: [{ RuleNumber: 100, Egress: true }] }],
          },
        };
        const cluster = { Ref: 'Cluster' };
        const group = { InstanceCount: 1, InstanceType: 'm5.xlarge' };
        const rule = { Protocol: -1, RuleAction: 'allow' };
        const cases = [
          {
            type: 'AWS::EMR::InstanceGroupConfig',
            literal: { ...group, JobFlowId: 'j-1', InstanceRole: 'TASK' },
            written: { ...group, JobFlowId: cluster, InstanceRole: either('CORE', 'TASK') },
            cfnId: 'ig-1',
          },
          {
            type: 'AWS::EMR::InstanceGroupConfig',
            literal: { ...group, JobFlowId: 'j-1', InstanceRole: 'TASK' },
            written: { ...group, JobFlowId: unknown, InstanceRole: either('CORE', 'TASK') },
            cfnId: 'ig-1',
          },
          {
            type: 'AWS::EMR::InstanceFleetConfig',
            literal: { ClusterId: 'j-1', InstanceFleetType: 'TASK' },
            written: { ClusterId: cluster, InstanceFleetType: either('CORE', 'TASK') },
            cfnId: 'if-1',
          },
          {
            type: 'AWS::EC2::VPNGatewayRoutePropagation',
            literal: { VpnGatewayId: 'vgw-1', RouteTableIds: ['rtb-1'] },
            written: { VpnGatewayId: unknown, RouteTableIds: [unknown] },
            cfnId: 'S-Prop-1',
          },
          {
            type: 'AWS::ElasticLoadBalancingV2::ListenerCertificate',
            literal: { ListenerArn: LISTENER, Certificates: [{ CertificateArn: CERTIFICATE }] },
            written: { ListenerArn: unknown, Certificates: [{ CertificateArn: unknown }] },
            cfnId: 'S-Cert-1',
          },
          {
            type: 'AWS::EC2::NetworkAclEntry',
            literal: { ...rule, NetworkAclId: 'acl-1', RuleNumber: 100, Egress: true },
            written: { ...rule, NetworkAclId: 'acl-1', RuleNumber: 100, Egress: either(true, false) },
            cfnId: 'S-Entry-1',
            typedId: 'acl-1|100|true',
          },
          {
            type: 'AWS::SNS::TopicPolicy',
            literal: { Topics: [topicArn('a'), topicArn('b')], PolicyDocument: {} },
            written: {
              Topics: [topicArn('a'), either(topicArn('b'), { Ref: 'AWS::NoValue' })],
              PolicyDocument: {},
            },
            cfnId: topicArn('b'),
            typedId: `${topicArn('a')},${topicArn('b')}`,
          },
        ];
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        const nestedRow = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } };
        type Bag = Record<string, unknown>;
        const stackWith = (resources: object) => ({
          ...template(resources as never),
          Parameters: {
            Elsewhere: { Type: 'String', Default: 'default' },
            Flag: { Type: 'String', Default: 'yes' },
          },
          Conditions: { C: { 'Fn::Equals': [{ Ref: 'Flag' }, 'yes'] } },
        });
        let dir: string;
        let restore: () => void;

        beforeEach(async () => {
          dir = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
          const { EMRClient } = await import('@aws-sdk/client-emr');
          const smithyClient = Object.getPrototypeOf(EMRClient.prototype) as {
            send: (command: object) => Promise<unknown>;
          };
          const send = vi
            .spyOn(smithyClient, 'send')
            .mockImplementation(async (c) => answers[c.constructor.name.replace(/Command$/, '')] ?? {});
          const { getAwsClients } = await import('../../../src/utils/aws-clients.js');
          const clients = vi.mocked(getAwsClients).getMockImplementation()!;
          const ask = { send: (c: object) => smithyClient.send(c) };
          vi.mocked(getAwsClients).mockImplementation(
            () => ({ ...clients(), ec2: ask }) as never
          );
          restore = () => {
            send.mockRestore();
            vi.mocked(getAwsClients).mockImplementation(clients);
          };
          const load = async (file: string, name: string): Promise<unknown> => {
            const module = (await import(`../../../src/provisioning/providers/${file}.ts`)) as Record<
              string,
              new () => unknown
            >;
            return new module[name]!();
          };
          const real: Record<string, unknown> = {
            'AWS::EMR::InstanceGroupConfig': await load(
              'emr-instance-group-config-provider',
              'EMRInstanceGroupConfigProvider'
            ),
            'AWS::EMR::InstanceFleetConfig': await load(
              'emr-instance-fleet-config-provider',
              'EMRInstanceFleetConfigProvider'
            ),
            'AWS::EC2::VPNGatewayRoutePropagation': await load(
              'ec2-vpn-gateway-route-propagation-provider',
              'EC2VPNGatewayRoutePropagationProvider'
            ),
            'AWS::ElasticLoadBalancingV2::ListenerCertificate': await load(
              'elbv2-listener-certificate-provider',
              'ELBv2ListenerCertificateProvider'
            ),
            'AWS::EC2::NetworkAclEntry': await load('ec2-provider', 'EC2Provider'),
            'AWS::SNS::TopicPolicy': await load('sns-topic-policy-provider', 'SNSTopicPolicyProvider'),
          };
          (real['AWS::ElasticLoadBalancingV2::ListenerCertificate'] as { elbv2Client: unknown }).elbv2Client =
            ask;
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockImplementation((t: string) =>
            t === 'AWS::EMR::Cluster'
              ? { import: async () => ({ physicalId: 'j-1', attributes: { Id: 'j-1' } }) }
              : real[t]
          );
        });
        afterEach(() => {
          restore();
          rmSync(dir, { recursive: true, force: true });
        });

        /** Imports `resources`, in the root or in a child stack, as CloudFormation deployed them. */
        const migrate = async (resources: Bag, cfnId: string, nested: boolean, args: string[] = []) => {
          const childPath = join(dir, 'Child.nested.template.json');
          writeFileSync(childPath, JSON.stringify(stackWith(resources)));
          const root = stackWith(nested ? { Child: nestedRow } : resources);
          mockSynthesize.mockResolvedValue({
            stacks: [
              { ...stackInfo('P', root), ...(nested && { nestedTemplates: { Child: childPath } }) },
            ],
          });
          mockReadDeployedTemplate.mockImplementation(async (...call: unknown[]) =>
            call[1] === 'P' ? root : stackWith(resources)
          );
          const ids = new Map([
            ['R', cfnId],
            ['Cluster', 'j-1'],
          ]);
          const node = (id: string, physicalIds: Map<string, string>, below = new Map()) => ({
            stackName: id,
            physicalId: id,
            resources: physicalIds,
            nested: below,
          });
          mockGetCfnResourceTree.mockResolvedValue(
            nested
              ? node('P', new Map([['Child', childArn]]), new Map([['Child', node(childArn, ids)]]))
              : node('P', ids)
          );
          const argv = ['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation', ...args];
          await runImport(argv).catch((error: Error) => {
            expect(error.message).toContain('process.exit-mock');
          });
        };
        const saved = (stack: string) =>
          mockSaveState.mock.calls.findLast((c) => c[0] === stack)?.[2] as
            | { resources: Record<string, { physicalId: string }> }
            | undefined;
        const cluster1 = {
          Type: 'AWS::EMR::Cluster',
          Properties: { Name: 'c', Instances: {}, JobFlowRole: 'r', ServiceRole: 's' },
        };

        it.each(cases.flatMap((c) => [false, true].map((nested) => ({ ...c, nested }))))(
          '$type, nested: $nested, written as $written',
          async ({ type, literal, written, cfnId, typedId = cfnId, nested }) => {
            const withCluster = JSON.stringify(written).includes('"Cluster"');
            const of = (Properties: object) => ({
              ...(withCluster && { Cluster: cluster1 }),
              R: { Type: type, Properties },
            });
            const stack = nested ? 'P~Child' : 'P';
            await migrate(of(written), cfnId, nested);
            expect(saved(stack)?.resources['R']).toBeUndefined();
            const reason = errorSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes(type))!;

            // Only what the message says to write is written.
            const named = / the literal value of (.+?) in the template/.exec(reason)?.[1]?.split(' and ');
            const followed = { ...written, ...Object.fromEntries((named ?? []).map((k) => [k, (literal as Bag)[k]])) };
            const root = saved('P') ?? { resources: {} };
            let logicalId = 'R';
            if (nested) {
              const again = /run 'cdk deploy' and then the migration again(?: with (--force))?/.exec(reason);
              expect(again).not.toBeNull();
              // The declined run wrote the root's state.
              mockGetState.mockImplementation(async (name) =>
                name === 'P' ? ({ state: root, etag: '"e"' } as never) : null
              );
              await migrate(of(followed), cfnId, true, again![1] === undefined ? [] : [again![1]]);
              expect(saved(stack)?.resources['R']).toBeDefined();
              expect(reason).toContain('move the resource to the top-level stack');
              logicalId = 'Moved';
            }
            const inRoot = nested
              ? { Child: nestedRow, Moved: { Type: type, Properties: followed } }
              : of(followed);
            mockSynthesize.mockResolvedValue({ stacks: [stackInfo('P', stackWith(inRoot))] });
            mockGetState.mockImplementation(async (name) =>
              name === 'P' ? ({ state: root, etag: '"e"' } as never) : null
            );
            mockSaveState.mockClear();
            await runImport(['import', 'P', '--app', 'x', '--yes', '--resource', `${logicalId}=${typedId}`]);
            expect(saved('P')?.resources[logicalId]).toMatchObject({ physicalId: typedId });
          }
        );

        it('AWS::EMR::InstanceGroupConfig, whose cluster of the same stack is in state already', async () => {
          const resources = {
            Cluster: cluster1,
            R: {
              Type: 'AWS::EMR::InstanceGroupConfig',
              Properties: { ...group, JobFlowId: cluster, InstanceRole: 'TASK' },
            },
          };
          await migrate(resources, 'ig-1', false);
          const state = structuredClone(saved('P')!);
          delete state.resources['R'];
          mockGetState.mockImplementation(async (name) =>
            name === 'P' ? ({ state, etag: '"e"' } as never) : null
          );
          mockSaveState.mockClear();
          const command = ['import', 'P', '--app', 'x', '--yes', '--resource', 'R=ig-1'];
          await runPartialImport(command);
          const reason = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(reason).toContain('with --force when it is in state already');
          await runImport([...command, '--resource', 'Cluster=j-1', '--force']);
          expect(saved('P')?.resources['R']).toMatchObject({ physicalId: 'ig-1' });
        });
      });

      it("writes the child's state under cdkd/<parent>~<child>/<region>/state.json with parentStack populated", async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: { Bucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation(
            (t: string) => t !== 'AWS::CloudFormation::Stack'
          );
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'b-real', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Bucket', 'b-real']]),
                  nested: new Map(),
                },
              ],
            ]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const lockCalls = mockAcquireLock.mock.calls as unknown as unknown[][];
          const rootLock = lockCalls.find((c) => c[0] === 'P');
          const childLock = lockCalls.find((c) => c[0] === 'P~Child');
          expect(rootLock?.[2]).toEqual(expect.stringMatching(/@.+:\d+$/));
          expect(childLock?.[2]).toBe(rootLock?.[2]);

          const childSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child'
          ) as unknown as [
            string,
            string,
            {
              parentStack?: string;
              parentLogicalId?: string;
              parentRegion?: string;
              resources: Record<string, unknown>;
              version: number;
            },
          ];
          expect(childSave).toBeDefined();
          expect(childSave[1]).toBe('us-east-1');
          expect(childSave[2].parentStack).toBe('P');
          expect(childSave[2].parentLogicalId).toBe('Child');
          expect(childSave[2].parentRegion).toBe('us-east-1');
          expect(Object.keys(childSave[2].resources)).toContain('Bucket');
          const childLockAcquire = mockAcquireLock.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          const childLockRelease = mockReleaseLock.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          expect(childLockAcquire).toBeDefined();
          expect(childLockRelease).toBeDefined();
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it("passes the pre-built resourceTree to prepareCloudFormationStackRetirement", async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation(
            (t: string) => t !== 'AWS::CloudFormation::Stack'
          );
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
          });
          const tree = {
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', 'arn:...:stack/Child/u']]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: 'arn:...:stack/Child/u',
                  physicalId: 'arn:...:stack/Child/u',
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          };
          mockGetCfnResourceTree.mockResolvedValue(tree);

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          expect(mockPrepareRetirement).toHaveBeenCalledTimes(1);
          const arg = mockPrepareRetirement.mock.calls[0]![0] as { resourceTree?: unknown };
          expect(arg.resourceTree).toBe(tree);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('releases the per-child lock in finally even when provider.import throws mid-walk', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-failure-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Bucket: { Type: 'AWS::S3::Bucket', Properties: {} },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          // `importOne` turns provider throws into `failed` rows, so fail the child's saveState to
          // throw inside the lock.
          const bucketImportSpy = vi.fn(async () => ({ physicalId: 'b', attributes: {} }));
          mockGetProvider.mockReturnValue({ import: bucketImportSpy });
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', 'arn:..:stack/Child/u']]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: 'arn:..:stack/Child/u',
                  physicalId: 'arn:..:stack/Child/u',
                  resources: new Map([['Bucket', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          mockSaveState.mockImplementation((stackName: unknown) => {
            if (stackName === 'P~Child') {
              return Promise.reject(new Error('synthetic child saveState failure'));
            }
            return Promise.resolve('etag');
          });

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();

          const childAcquires = mockAcquireLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          const childReleases = mockReleaseLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          expect(childAcquires).toHaveLength(1);
          expect(childReleases).toHaveLength(1);
          const rootReleases = mockReleaseLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P'
          );
          expect(rootReleases).toHaveLength(1);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it("applies the Default-only retry to the NESTED CHILD's own parameters too (issue #2321)", async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-2321-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Parameters: {
                VpcId: { Type: 'String' },
                Stage: { Type: 'String', Default: 'dev' },
              },
              Resources: {
                ChildBucket: {
                  Type: 'AWS::S3::Bucket',
                  Properties: { BucketName: { 'Fn::Sub': 'child-${Stage}-bucket' } },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'child-bucket-real', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['ChildBucket', 'child-bucket-real']]),
                  nested: new Map(),
                },
              ],
            ]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const childSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child'
          ) as unknown as [
            string,
            string,
            { resources: Record<string, { properties: Record<string, unknown> }> },
          ];
          expect(childSave).toBeDefined();
          expect(childSave[2].resources['ChildBucket']?.properties['BucketName']).toBe(
            'child-dev-bucket'
          );
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it.each([
        [undefined, '`aws sts get-caller-identity`'],
        ['prod', '`aws --profile prod sts get-caller-identity`'],
      ])('errors with clear message when STS GetCallerIdentity returns no Account (profile %s)', async (profile, check) => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-sts-'));
        try {
          setPasteableAwsProfile(profile);
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: { B: { Type: 'AWS::S3::Bucket', Properties: {} } },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'b', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['B', 'b']]),
                  nested: new Map(),
                },
              ],
            ]),
          });
          stsSend.mockResolvedValueOnce({} as never);

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();
          const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
          expect(lastError).toMatch(/STS GetCallerIdentity returned no Account/);
          expect(lastError).toContain(check);
          expect(mockSaveState).not.toHaveBeenCalled();
          expect(mockPrepareRetirement).not.toHaveBeenCalled();
        } finally {
          setPasteableAwsProfile(undefined);
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('writes child state recursively for depth-2 (grandchild) nested stacks', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-d2-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          const grandchildTemplatePath = join(tmpdirPath, 'Grandchild.nested.template.json');
          writeFileSync(
            grandchildTemplatePath,
            JSON.stringify({
              Resources: {
                GrandchildBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
              },
            })
          );
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                ChildBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
                ChildNoImpl: { Type: 'AWS::SQS::Queue', Properties: {} },
                Grandchild: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': 'Grandchild.nested.template.json' },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation(
            (t: string) => t !== 'AWS::CloudFormation::Stack' && t !== 'AWS::SQS::Queue'
          );
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'phys', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid-c';
          const grandchildArn =
            'arn:aws:cloudformation:us-east-1:123:stack/Grandchild/uuid-g';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([
                    ['ChildBucket', 'cb-real'],
                    ['Grandchild', grandchildArn],
                  ]),
                  nested: new Map([
                    [
                      'Grandchild',
                      {
                        stackName: grandchildArn,
                        physicalId: grandchildArn,
                        resources: new Map([['GrandchildBucket', 'gb-real']]),
                        nested: new Map(),
                      },
                    ],
                  ]),
                },
              ],
            ]),
          });

          const childPrior = { ...existingRecord('P~Child'), parentStack: 'P' };
          mockGetState.mockImplementation((async (s: string) =>
            s === 'P~Child' ? { state: childPrior, etag: 'e' } : null) as never);
          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const saveCalls = mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);
          expect(saveCalls).toContain('P');
          expect(saveCalls).toContain('P~Child');
          expect(saveCalls).toContain('P~Child~Grandchild');
          expect(mockMarkRollbackJournalImported.mock.calls.find((c) => c[0] === 'P~Child')?.[3]).toEqual(childPrior);
          const markFor = (stack: string) =>
            mockMarkRollbackJournalImported.mock.calls.find((c) => c[0] === stack);
          expect(markFor('P~Child')?.[2]).toEqual([
            { logicalId: 'ChildBucket', physicalId: 'phys', resourceType: 'AWS::S3::Bucket' },
            {
              logicalId: 'Grandchild',
              physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/P~Child/Grandchild',
              resourceType: 'AWS::CloudFormation::Stack',
            },
          ]);
          expect(markFor('P~Child~Grandchild')?.[2]).toEqual([
            { logicalId: 'GrandchildBucket', physicalId: 'phys', resourceType: 'AWS::S3::Bucket' },
          ]);
          const childMark = mockMarkRollbackJournalImported.mock.calls.findIndex((c) => c[0] === 'P~Child');
          const childSave = mockSaveState.mock.calls.findIndex((c) => (c as unknown[])[0] === 'P~Child');
          expect(mockMarkRollbackJournalImported.mock.invocationCallOrder[childMark]!).toBeLessThan(
            mockSaveState.mock.invocationCallOrder[childSave]!
          );

          const grandSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child~Grandchild'
          ) as unknown as [
            string,
            string,
            {
              parentStack?: string;
              parentLogicalId?: string;
              parentRegion?: string;
              resources: Record<string, unknown>;
            },
          ];
          expect(grandSave[1]).toBe('us-east-1');
          expect(grandSave[2].parentStack).toBe('P~Child');
          expect(grandSave[2].parentLogicalId).toBe('Grandchild');
          expect(grandSave[2].parentRegion).toBe('us-east-1');
          expect(Object.keys(grandSave[2].resources)).toContain('GrandchildBucket');
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('follows the RAW grandchild aws:asset:path in asset-redirect mode (go-to-k/cdkd#3450)', async () => {
        const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
        const SRC = 'cdk-hnb659fds-assets-123-us-east-1';
        const TARGET = 'cdkd-assets-123-us-east-1';
        mockCreateAssetRedirectResolver.mockReturnValueOnce(async () =>
          buildAssetRedirectMap(
            {
              version: '38.0.0',
              files: {
                aaaa1111: {
                  displayName: 'Code',
                  source: { path: 'asset.aaaa1111', packaging: 'zip' },
                  destinations: { d1: { bucketName: SRC, objectKey: 'k.zip' } },
                },
              },
              dockerImages: {},
            },
            {
              assetBucket: TARGET,
              containerRepo: 'cdkd-container-assets-123-us-east-1',
              assetSupportVersion: 1,
              createdAt: '2026-07-15T00:00:00.000Z',
            },
            '123',
            'us-east-1'
          )
        );
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-raw-'));
        try {
          mkdirSync(join(tmpdirPath, SRC));
          mkdirSync(join(tmpdirPath, TARGET));
          const leaf = (logicalId: string) =>
            JSON.stringify({ Resources: { [logicalId]: { Type: 'AWS::S3::Bucket', Properties: {} } } });
          writeFileSync(join(tmpdirPath, SRC, 'x.json'), leaf('FromRawPath'));
          writeFileSync(join(tmpdirPath, TARGET, 'x.json'), leaf('FromRewrittenPath'));
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Grandchild: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': `${SRC}/x.json` },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'phys', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid-c';
          const grandchildArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grandchild/uuid-g';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Grandchild', grandchildArn]]),
                  nested: new Map([
                    [
                      'Grandchild',
                      {
                        stackName: grandchildArn,
                        physicalId: grandchildArn,
                        resources: new Map([
                          ['FromRawPath', 'raw-real'],
                          ['FromRewrittenPath', 'rewritten-real'],
                        ]),
                        nested: new Map(),
                      },
                    ],
                  ]),
                },
              ],
            ]),
          });

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          const grandSave = mockSaveState.mock.calls.find(
            (c) => (c as unknown[])[0] === 'P~Child~Grandchild'
          ) as unknown as [string, string, { resources: Record<string, unknown> }];
          expect(Object.keys(grandSave[2].resources)).toEqual(['FromRawPath']);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('rejects absolute aws:asset:path on grandchild nested templates', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-abs-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Grandchild: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': '/abs/foo.json' },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'phys', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const grandchildArn =
            'arn:aws:cloudformation:us-east-1:123:stack/Grandchild/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Grandchild', grandchildArn]]),
                  nested: new Map([
                    [
                      'Grandchild',
                      {
                        stackName: grandchildArn,
                        physicalId: grandchildArn,
                        resources: new Map(),
                        nested: new Map(),
                      },
                    ],
                  ]),
                },
              ],
            ]),
          });

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();
          const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
          expect(lastError).toMatch(/grandchild nested-stack/);
          expect(lastError).toMatch(/absolute/);
          expect(lastError).toMatch(/Grandchild/);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('rejects a grandchild aws:asset:path that escapes the assembly directory', async () => {
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-escape-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                Grandchild: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'x' },
                  Metadata: { 'aws:asset:path': '../outside.json' },
                },
              },
            })
          );
          const tmpl = template({
            Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
          });
          mockSynthesize.mockResolvedValue({
            stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childTemplatePath } }],
          });
          mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
          mockGetProvider.mockReturnValue({
            import: vi.fn(async () => ({ physicalId: 'phys', attributes: {} })),
          });
          const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
          const grandchildArn =
            'arn:aws:cloudformation:us-east-1:123:stack/Grandchild/uuid';
          mockGetCfnResourceTree.mockResolvedValue({
            stackName: 'P',
            physicalId: 'P',
            resources: new Map([['Child', childArn]]),
            nested: new Map([
              [
                'Child',
                {
                  stackName: childArn,
                  physicalId: childArn,
                  resources: new Map([['Grandchild', grandchildArn]]),
                  nested: new Map([
                    [
                      'Grandchild',
                      {
                        stackName: grandchildArn,
                        physicalId: grandchildArn,
                        resources: new Map(),
                        nested: new Map(),
                      },
                    ],
                  ]),
                },
              ],
            ]),
          });

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();
          const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
          expect(lastError).toMatch(/grandchild nested-stack/);
          expect(lastError).toMatch(/Grandchild/);
          expect(lastError).toMatch(/resolves to .*outside\.json, outside .*\./);
          expect(lastError).not.toMatch(/which is absolute/);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('rejects when synth template ↔ AWS tree have mismatched nested-stack ids', async () => {
        const tmpl = template({
          AOnly: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { AOnly: '/tmp/x' } }],
        });
        mockHasProvider.mockReturnValue(false);
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map(),
          nested: new Map([
            [
              'BOnly',
              {
                stackName: 'arn:..b',
                physicalId: 'arn:..b',
                resources: new Map(),
                nested: new Map(),
              },
            ],
          ]),
        });

        await expect(
          runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
        ).rejects.toThrow();
        const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
        expect(lastError).toMatch(/AOnly/);
        expect(lastError).toMatch(/BOnly/);
        expect(mockPrepareRetirement).not.toHaveBeenCalled();
      });
    });
  });

  describe('the property pre-flight over nested children (go-to-k/cdkd#7592)', () => {
    const BOGUS = 'CdkdBogus7592';
    const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
    const grandArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grand/uuid';
    const param = (properties: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: 'v', ...properties },
      ...extra,
    });
    let dir: string;
    let providerImport: ReturnType<typeof vi.fn>;
    const savedStacks = (): unknown[] => mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);

    function setup(
      child: Record<string, unknown>,
      opts: { childSections?: Record<string, unknown>; grand?: Record<string, unknown> } = {}
    ): void {
      const childPath = join(dir, 'Child.nested.template.json');
      writeFileSync(
        childPath,
        JSON.stringify({
          Resources: {
            ...child,
            ...(opts.grand && {
              Grand: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: { TemplateURL: 'g' },
                Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
              },
            }),
          },
          ...opts.childSections,
        })
      );
      if (opts.grand) {
        writeFileSync(join(dir, 'Grand.nested.template.json'), JSON.stringify({ Resources: opts.grand }));
      }
      const tmpl = template({
        Root: param(),
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childPath } }],
      });
      const ids = (rows: Record<string, unknown>) =>
        Object.keys(rows).map((id) => [id, `${id}-p`] as [string, string]);
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'P',
        physicalId: 'P',
        resources: new Map([['Root', 'Root-p'], ['Child', childArn]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: childArn,
              physicalId: childArn,
              resources: new Map([...ids(child), ...(opts.grand ? [['Grand', grandArn] as [string, string]] : [])]),
              nested: new Map(
                opts.grand
                  ? [
                      [
                        'Grand',
                        {
                          stackName: grandArn,
                          physicalId: grandArn,
                          resources: new Map(ids(opts.grand)),
                          nested: new Map(),
                        },
                      ],
                    ]
                  : []
              ),
            },
          ],
        ]),
      });
    }

    const migrate = (...extra: string[]) =>
      runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation', ...extra]);
    async function refusal(): Promise<string> {
      errorSpy.mockClear();
      await expect(migrate()).rejects.toThrow();
      return errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    }

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7592-'));
      providerImport = vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => ({
        physicalId: input.knownPhysicalId ?? `${input.logicalId}-p`,
        attributes: {},
      }));
      mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
      mockGetProvider.mockImplementation(() => ({ import: providerImport }));
      mockDescribeType.mockResolvedValue({
        Schema: JSON.stringify({
          properties: Object.fromEntries(['Type', 'Value', 'Name', 'Tags'].map((k) => [k, {}])),
        }),
      });
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('refuses a child key its type does not have before the dispatch reads AWS', async () => {
      setup({ ChildParam: param({ [BOGUS]: 'x' }) });
      const message = await refusal();
      expect(message).toContain(`P~Child/ChildParam (AWS::SSM::Parameter): property ${BOGUS}`);
      expect(message).toContain('so nothing was imported and cdkd state was not written. Neither');
      expect(mockDescribeType).toHaveBeenCalledWith('AWS::SSM::Parameter');
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('refuses a missing required property in a grandchild before the dispatch', async () => {
      setup({ ChildParam: param() }, { grand: { GrandParam: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String' } } } });
      const message = await refusal();
      expect(message).toContain(
        'P~Child~Grand/GrandParam (AWS::SSM::Parameter): missing required property Value'
      );
      expect(message).toContain('so nothing was imported and cdkd state was not written.');
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("stops before any write on a child template it cannot read", async () => {
      setup({ ChildParam: param() });
      const tmpl = template({
        Root: param(),
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'x' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: join(dir, 'missing.json') } }],
      });
      expect(await refusal()).toContain("Failed to read nested-stack template for 'Child'");
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("checks a removed resource by the definition CloudFormation deployed (#7402)", async () => {
      setup({ ChildParam: param() });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? { Resources: { ChildParam: param(), Removed: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String' } } } }
          : { Resources: {} }
      );
      const tree = await mockGetCfnResourceTree();
      tree.nested.get('Child')!.resources.set('Removed', 'Removed-p');
      mockGetCfnResourceTree.mockResolvedValue(tree);
      expect(await refusal()).toContain(
        'P~Child/Removed (AWS::SSM::Parameter): missing required property Value'
      );
      expect(providerImport).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("decides a child's Fn::If key with its own verdicts before the root writes", async () => {
      const withCondition = (region: string) =>
        setup(
          { ChildParam: param({ [BOGUS]: { 'Fn::If': ['HasKey', 'x', { Ref: 'AWS::NoValue' }] } }) },
          { childSections: { Conditions: { HasKey: { 'Fn::Equals': [{ Ref: 'AWS::Region' }, region] } } } }
        );
      withCondition('us-east-1');
      const message = await refusal();
      expect(message).toContain(`P~Child/ChildParam (AWS::SSM::Parameter): property ${BOGUS}`);
      expect(message).toContain(
        'so cdkd state was not written and the CloudFormation stack was not deleted. Neither'
      );
      expect(providerImport).toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();

      withCondition('eu-west-1');
      mockReadDeployedTemplate.mockClear();
      await migrate();
      expect(savedStacks()).toEqual(['P', 'P~Child']);
      expect(mockReadDeployedTemplate.mock.calls.map((c) => c[1])).toEqual(['P', childArn]);
    });

    it('leaves to the deploy an Fn::If key whose condition reads a child parameter', async () => {
      setup(
        { ChildParam: param({ [BOGUS]: { 'Fn::If': ['HasKey', 'x', { Ref: 'AWS::NoValue' }] } }) },
        {
          childSections: {
            Parameters: { Stage: { Type: 'String', Default: 'prod' } },
            Conditions: { HasKey: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
          },
        }
      );
      await migrate();
      expect(savedStacks()).toEqual(['P', 'P~Child']);
      expect(mockDescribeType).not.toHaveBeenCalled();
    });

    it('leaves to the deploy an Fn::If key whose condition reads the stack name', async () => {
      setup(
        { ChildParam: param({ [BOGUS]: { 'Fn::If': ['HasKey', 'x', { Ref: 'AWS::NoValue' }] } }) },
        {
          childSections: {
            Conditions: { HasKey: { 'Fn::Equals': [{ Ref: 'AWS::StackName' }, 'UnknownStack'] } },
          },
        }
      );
      await migrate();
      expect(savedStacks()).toEqual(['P', 'P~Child']);
    });

    it("checks a grandchild by the definitions the walk records, its parent's secret parameters included", async () => {
      setup(
        { ChildParam: param() },
        {
          childSections: { Parameters: { S: { Type: 'String' } } },
          grand: { GrandParam: param({ [BOGUS]: 'x' }) },
        }
      );
      const childPath = join(dir, 'Child.nested.template.json');
      const child = JSON.parse(readFileSync(childPath, 'utf-8')) as CloudFormationTemplate;
      (child.Resources['Grand']!.Properties as Record<string, unknown>)['Parameters'] = { G: { Ref: 'S' } };
      writeFileSync(childPath, JSON.stringify(child));
      writeFileSync(
        join(dir, 'Grand.nested.template.json'),
        JSON.stringify({
          Parameters: { G: { Type: 'String' } },
          Resources: { GrandParam: param({ Value: { Ref: 'G' }, [BOGUS]: 'x' }) },
        })
      );
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo(
              'P',
              template({
                Root: param(),
                Child: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: {
                    TemplateURL: 'x',
                    Parameters: { S: '{{resolve:secretsmanager:s:SecretString:k}}' },
                  },
                },
              })
            ),
            nestedTemplates: { Child: childPath },
          },
        ],
      });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === grandArn
          ? { Parameters: { G: { Type: 'String' } }, Resources: { GrandParam: param({ Value: 'pasted' }) } }
          : { Resources: {} }
      );
      expect(await refusal()).toContain(`P~Child~Grand/GrandParam (AWS::SSM::Parameter): property ${BOGUS}`);
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it("checks a child resource whose own Condition its verdicts decide true", async () => {
      for (const [equal, refused] of [
        [false, false],
        [true, true],
      ] as const) {
        setup(
          { ChildParam: param({ [BOGUS]: 'x' }, { Condition: 'Keep' }) },
          { childSections: { Conditions: { Keep: { 'Fn::Equals': ['a', equal ? 'a' : 'b'] } } } }
        );
        mockSaveState.mockClear();
        if (refused) {
          expect(await refusal()).toContain(
            'so cdkd state was not written and the CloudFormation stack was not deleted.'
          );
          expect(mockSaveState).not.toHaveBeenCalled();
        } else {
          await migrate();
          expect(savedStacks()).toEqual(['P', 'P~Child']);
        }
      }
    });

    it('refuses, at the child, a row the dispatch moved back to its synthesized properties', async () => {
      setup({ Param: param({ [BOGUS]: 'x' }) });
      mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
        args[1] === childArn
          ? { Resources: { Param: param({ Value: { Ref: 'Removed' } }), Removed: param() } }
          : { Resources: {} }
      );
      const tree = await mockGetCfnResourceTree();
      tree.nested.get('Child')!.resources.set('Removed', 'Removed-p');
      mockGetCfnResourceTree.mockResolvedValue(tree);
      providerImport.mockImplementation(async (input: { logicalId: string; knownPhysicalId?: string }) => {
        if (input.logicalId === 'Removed') throw new Error('gone');
        return { physicalId: input.knownPhysicalId ?? 'x', attributes: {} };
      });
      const message = await refusal();
      expect(message).toContain(`P~Child/Param (AWS::SSM::Parameter): property ${BOGUS}`);
      expect(message).toContain(
        "so cdkd state for nested stack P~Child was not written (the parent's and earlier nested stacks' were)"
      );
      expect(savedStacks()).toEqual(['P']);
      expect(mockReleaseLock.mock.calls.map((c) => (c as unknown[])[0])).toContain('P~Child');
    });
  });

  describe('intrinsic resolution in state.properties (issue #328)', () => {
    it('resolves Fn::GetAtt: [..., "Arn"] in Lambda Permission FunctionName to the function ARN', async () => {
      const tmpl = template({
        MyFn: {
          Type: 'AWS::Lambda::Function',
          Properties: { Code: { ZipFile: 'x' }, Role: 'arn:aws:iam::123456789012:role/r' },
          Metadata: { 'aws:cdk:path': 'S/MyFn' },
        },
        MyPerm: {
          Type: 'AWS::Lambda::Permission',
          Properties: {
            FunctionName: { 'Fn::GetAtt': ['MyFn', 'Arn'] },
            Action: 'lambda:InvokeFunction',
            Principal: 'apigateway.amazonaws.com',
          },
          Metadata: { 'aws:cdk:path': 'S/MyPerm' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::Lambda::Function') {
          return { import: vi.fn(async () => ({ physicalId: 'my-fn-1234ABCD', attributes: {} })) };
        }
        if (t === 'AWS::Lambda::Permission') {
          return { import: vi.fn(async () => ({ physicalId: 'my-fn-1234ABCD/perm-id', attributes: {} })) };
        }
        return {};
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyPerm']?.properties['FunctionName']).toBe(
        'arn:aws:lambda:us-east-1:123456789012:function:my-fn-1234ABCD'
      );
      expect(state.resources['MyPerm']?.properties['Action']).toBe('lambda:InvokeFunction');
      expect(state.resources['MyPerm']?.properties['Principal']).toBe('apigateway.amazonaws.com');
    });

    describe('AWS::StackId tail over a write-ahead sibling (go-to-k/cdkd#6170)', () => {
      const SIBLING_ID = '0b5c6a1e-3f2d-4c8b-9a7e-1d2c3b4a5f60';
      const importWith = async (
        sibling: { stackInstanceId: string; stackIdFromInstance: boolean }
      ): Promise<{ stackInstanceId?: string; stackIdFromInstance?: boolean; resources: Record<string, { properties: Record<string, unknown> }> }> => {
        const tmpl = template({
          MyBucket: {
            Type: 'AWS::S3::Bucket',
            Properties: {
              BucketName: {
                'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }],
              },
            },
            Metadata: { 'aws:cdk:path': 'S/MyBucket' },
          },
        });
        mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
        mockHasProvider.mockReturnValue(true);
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'adopted-bucket', attributes: {} })),
        });
        mockPeekStackInstanceSibling.mockResolvedValueOnce(sibling);
        mockStackInstanceIdForFirstWrite.mockResolvedValueOnce(sibling.stackInstanceId);

        await runImport(['import', '--app', 'x', '--yes']);

        expect(mockPeekStackInstanceSibling).toHaveBeenCalledWith('S', 'us-east-1');
        return mockSaveState.mock.calls[0]![2] as Awaited<ReturnType<typeof importWith>>;
      };

      it('a sibling carrying the flag marks the record BEFORE properties resolve', async () => {
        const state = await importWith({ stackInstanceId: SIBLING_ID, stackIdFromInstance: true });
        expect(state.resources['MyBucket']?.properties['BucketName']).toBe(
          stackIdTailFromInstanceId(SIBLING_ID)
        );
        expect(state.stackInstanceId).toBe(SIBLING_ID);
        expect(state.stackIdFromInstance).toBe(true);
      });

      it('a legacy sibling (flag false) keeps the cdkd tail and leaves the record unmarked', async () => {
        const state = await importWith({ stackInstanceId: SIBLING_ID, stackIdFromInstance: false });
        expect(state.resources['MyBucket']?.properties['BucketName']).toBe('cdkd');
        expect(state.stackInstanceId).toBe(SIBLING_ID);
        expect(state.stackIdFromInstance).toBeUndefined();
      });
    });

    it('resolves Ref to a sibling resource\'s physical ID', async () => {
      const tmpl = template({
        MyRole: {
          Type: 'AWS::IAM::Role',
          Properties: { AssumeRolePolicyDocument: { Statement: [] } },
          Metadata: { 'aws:cdk:path': 'S/MyRole' },
        },
        MyPolicy: {
          Type: 'AWS::IAM::Policy',
          Properties: {
            PolicyName: 'my-policy',
            PolicyDocument: { Statement: [] },
            Roles: [{ Ref: 'MyRole' }],
          },
          Metadata: { 'aws:cdk:path': 'S/MyPolicy' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::IAM::Role') {
          return { import: vi.fn(async () => ({ physicalId: 'my-role-physical', attributes: {} })) };
        }
        if (t === 'AWS::IAM::Policy') {
          return { import: vi.fn(async () => ({ physicalId: 'my-policy-physical', attributes: {} })) };
        }
        return {};
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyPolicy']?.properties['Roles']).toEqual(['my-role-physical']);
      expect(state.resources['MyPolicy']?.properties['PolicyName']).toBe('my-policy');
    });

    it('leaves literal properties untouched (no intrinsics is a no-op pass)', async () => {
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {
            BucketName: 'my-bucket-12345',
            VersioningConfiguration: { Status: 'Enabled' },
          },
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'my-bucket-12345', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyBucket']?.properties).toEqual({
        BucketName: 'my-bucket-12345',
        VersioningConfiguration: { Status: 'Enabled' },
      });
    });

    it('names the UNBINDABLE PARAMETER in the warn, and persists the raw Fn::Sub rather than the literal (issue #2285)', async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: { Stage: { Type: 'String' } },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'topic-${Stage}' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      const topicName = state.resources['MyTopic']?.properties['TopicName'];
      expect(topicName).toEqual({ 'Fn::Sub': 'topic-${Stage}' });
      expect(topicName).not.toBe('topic-${Stage}');

      const warned = warnSpy.mock.calls.flat().join('\n');
      expect(warned).toContain(
        "declares parameter(s) with no 'Default' that an import cannot bind (Stage)"
      );
      expect(warned).toContain(
        "remove this resource from state with cdkd orphan '<StackPath/Path/To/Resource>'"
      );
    });

    it("binds a sibling parameter's own Default when another parameter is unbindable, so its Fn::Sub is RESOLVED not persisted verbatim (issue #2321)", async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          Stage: { Type: 'String', Default: 'dev' },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'app-${Stage}-topic' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-dev-topic');
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        'Failed to resolve intrinsics in Properties for imported resource MyTopic ('
      );
    });

    it('still refuses the UNBINDABLE parameter and names only it, while its Default-carrying sibling resolves (issues #2285 + #2321)', async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          Stage: { Type: 'String', Default: 'dev' },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'app-${Stage}-topic' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
          MyQueue: {
            Type: 'AWS::SQS::Queue',
            Properties: { QueueName: { 'Fn::Sub': 'app-${VpcId}-queue' } },
            Metadata: { 'aws:cdk:path': 'S/MyQueue' },
          },
        },
      } as unknown as CloudFormationTemplate;
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockImplementation((t: string) => {
        if (t === 'AWS::SNS::Topic') {
          return { import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })) };
        }
        return { import: vi.fn(async () => ({ physicalId: 'queue-url', attributes: {} })) };
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-dev-topic');
      expect(state.resources['MyQueue']?.properties['QueueName']).toEqual({
        'Fn::Sub': 'app-${VpcId}-queue',
      });

      const warned = warnSpy.mock.calls.flat().join('\n');
      expect(warned).toContain(
        'Failed to resolve intrinsics in Properties for imported resource MyQueue (AWS::SQS::Queue)'
      );
      const clause = /declares parameter\(s\) with no 'Default' that an import cannot bind \(([^)]*)\)/.exec(
        warned
      );
      expect(clause?.[1]).toBe('VpcId');
    });

    it("binds a FALSY Default -- the `'Default' in definition` presence test, not truthiness (issue #2321)", async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          Suffix: { Type: 'String', Default: '' },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'app-${Suffix}-topic' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app--topic');
    });

    it("treats a PRESENT `Default: undefined` key as a binding, matching resolveParameters (issue #2321)", async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          Ghost: { Type: 'String', Default: undefined },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'app-${Ghost}-topic' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-undefined-topic');
      expect(state.resources['MyTopic']?.properties['TopicName']).not.toBe('app-${Ghost}-topic');
    });

    it('resolves an SSM-typed Default through the retry, which is why the retry re-enters resolveParameters (issue #2321)', async () => {
      // The retry must keep the `...template` spread: `resolveParameters` walks `Resources` for
      // references, and without them the SSM lookup is skipped.
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          ImageId: {
            Type: 'AWS::SSM::Parameter::Value<String>',
            Default: '/my/image/id',
          },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: { TopicName: { 'Fn::Sub': 'app-${ImageId}-topic' } },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      ssmSend.mockImplementation(async () => ({ Parameter: { Value: 'ami-0abc' } }));
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-ami-0abc-topic');
      expect(ssmSend).toHaveBeenCalled();
    });

    it('falls back to an empty bag when the Default-only retry ITSELF throws, and still writes state (issue #2321)', async () => {
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: {
          VpcId: { Type: 'String' },
          ImageId: {
            Type: 'AWS::SSM::Parameter::Value<String>',
            Default: '/missing/image/id',
          },
          Stage: { Type: 'String', Default: 'dev' },
        },
        Resources: {
          MyTopic: {
            Type: 'AWS::SNS::Topic',
            Properties: {
              TopicName: { 'Fn::Sub': 'app-${Stage}-topic' },
              DisplayName: { 'Fn::Sub': 'img-${ImageId}' },
            },
            Metadata: { 'aws:cdk:path': 'S/MyTopic' },
          },
        },
      } as unknown as CloudFormationTemplate;
      const notFound = Object.assign(
        new Error('Parameter /missing/image/id not found.'),
        { name: 'ParameterNotFound' }
      );
      ssmSend.mockImplementation(async () => {
        throw notFound;
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      // Known residual, pinned on purpose: the placeholder stays verbatim, and the resolver's
      // exclusion rests on this case.
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-${Stage}-topic');
    });

    it('warns and leaves raw intrinsic in place when reference cannot be resolved', async () => {
      const tmpl = template({
        MyPerm: {
          Type: 'AWS::Lambda::Permission',
          Properties: {
            FunctionName: { 'Fn::GetAtt': ['NotImportedFn', 'Arn'] },
            Action: 'lambda:InvokeFunction',
            Principal: 's3.amazonaws.com',
          },
          Metadata: { 'aws:cdk:path': 'S/MyPerm' },
        },
      });
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', tmpl)] });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'fn-arn/perm-id', attributes: {} })),
      });

      await runImport(['import', '--app', 'x', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Failed to resolve intrinsics in Properties for imported resource MyPerm \(AWS::Lambda::Permission\)/)
      );
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        "declares parameter(s) with no 'Default'"
      );
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      expect(state.resources['MyPerm']?.properties['FunctionName']).toEqual({
        'Fn::GetAtt': ['NotImportedFn', 'Arn'],
      });
    });
  });

  describe('stack tags in the recorded properties (#6887)', () => {
    const topicTemplate = (): CloudFormationTemplate =>
      template({
        Topic: {
          Type: 'AWS::SNS::Topic',
          Properties: { TopicName: 't', Tags: [{ Key: 'own', Value: 'mine' }] },
        },
      });
    function setup(tags: Record<string, string> | undefined): void {
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('S', topicTemplate()), ...(tags !== undefined && { tags }) }],
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['Topic', 'topic-arn']]),
        nested: new Map(),
      });
    }
    function savedNestedStackTags(stack: string): unknown {
      const call = (mockSaveState.mock.calls as unknown as [string, string, { nestedStackTags?: unknown }][]).find(
        (c) => c[0] === stack
      )!;
      return call[2].nestedStackTags;
    }
    function savedTags(stack = 'S'): unknown {
      const call = (
        mockSaveState.mock.calls as unknown as [
          string,
          string,
          { resources: Record<string, { properties: Record<string, unknown> }> },
        ][]
      ).find((c) => c[0] === stack)!;
      return call[2].resources['Topic']!.properties['Tags'];
    }

    it('records the synthesized stack tags after the resource\'s own, for an import that records the synthesized template', async () => {
      setup({ team: 'core', own: 'stack-loses' });

      await runImport(['import', '--app', 'x', '--yes', '--resource', 'Topic=topic-arn']);

      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'core' },
      ]);
      expect(mockReadDeployedStackTags).not.toHaveBeenCalled();
    });

    it('records the --tags override instead of the manifest stack tags, as the deploy would (go-to-k/cdkd#6909)', async () => {
      setup({ team: 'manifest', only: 'manifest' });

      await runImport([
        'import', '--app', 'x', '--yes', '--resource', 'Topic=topic-arn', '--tags', 'team=flag',
      ]);

      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'flag' },
      ]);
    });

    it('records cdk.json "tags" when --tags is absent (go-to-k/cdkd#6909)', async () => {
      setup({ team: 'manifest' });
      const cl = await import('../../../src/cli/config-loader.js');
      vi.mocked(cl.loadCdkJson).mockReturnValueOnce({
        tags: [{ Key: 'team', Value: 'cdk-json' }],
      });

      await runImport(['import', '--app', 'x', '--yes', '--resource', 'Topic=topic-arn']);

      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'cdk-json' },
      ]);
    });

    it('ignores --tags under a migration: it records what the CloudFormation stack holds (go-to-k/cdkd#6909)', async () => {
      setup({ team: 'manifest' });
      mockReadDeployedStackTags.mockResolvedValue({ team: 'deployed' });

      await runImport([
        'import', '--app', 'x', '--yes', '--migrate-from-cloudformation', '--tags', 'team=flag',
      ]);

      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'deployed' },
      ]);
    });

    it('refuses a stack tag CloudFormation refuses before importing or writing state (go-to-k/cdkd#9296)', async () => {
      setup({ 'aws:bad': '1' });

      await expect(
        runImport(['import', '--app', 'x', '--yes', '--resource', 'Topic=topic-arn'])
      ).rejects.toThrow('process.exit-mock');
      const errors = errorSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
      expect(errors).toMatch(/starts with "aws:".*Nothing has been published or provisioned/);
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    it('does not judge the synthesized stack tags under a migration, which records the deployed ones (go-to-k/cdkd#9296)', async () => {
      setup({ 'aws:bad': '1' });
      mockReadDeployedStackTags.mockResolvedValue({ team: 'deployed' });

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'deployed' },
      ]);
    });

    it('records the resource\'s own tags alone for a stack without stack tags', async () => {
      setup(undefined);

      await runImport(['import', '--app', 'x', '--yes', '--resource', 'Topic=topic-arn']);

      expect(savedTags()).toEqual([{ Key: 'own', Value: 'mine' }]);
    });

    it('records the tags the MIGRATED CloudFormation stack holds, not the synthesized ones: those are what CloudFormation propagated', async () => {
      setup({ team: 'synthesized' });
      mockReadDeployedStackTags.mockResolvedValue({ team: 'deployed' });

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      expect(mockReadDeployedStackTags.mock.calls.map((c) => c[1])).toEqual(['S']);
      expect(savedTags()).toEqual([
        { Key: 'own', Value: 'mine' },
        { Key: 'team', Value: 'deployed' },
      ]);
    });

    it('writes nothing when the migrated stack\'s tags cannot be read', async () => {
      setup({ team: 'synthesized' });
      mockReadDeployedStackTags.mockRejectedValue(
        new Error('--migrate-from-cloudformation: reading the stack tags failed. NOTHING WRITTEN.')
      );

      await expect(
        runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'reading the stack tags failed. NOTHING WRITTEN.'
      );
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
    });

    it('drops a carried nestedStackTags field when the migrated nested stack has no tags (go-to-k/cdkd#6900)', async () => {
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-stale-nested-tags-'));
      try {
        const childPath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(childPath, JSON.stringify(topicTemplate()));
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childPath } }],
        });
        mockGetState.mockImplementation(async (stack: string) =>
          stack === 'P'
            ? {
                state: {
                  version: 13,
                  stackName: 'P',
                  region: 'us-east-1',
                  resources: {},
                  outputs: {},
                  lastModified: 0,
                  nestedStackTags: { Stale: { a: 'b' } },
                },
                etag: '"e"',
              }
            : null
        );
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
        });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['Topic', 'topic-arn']]),
                nested: new Map(),
              },
            ],
          ]),
        });

        await runImport(['import', 'P', '--app', 'x', '--yes', '--force', '--migrate-from-cloudformation']);

        expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
        expect(savedNestedStackTags('P')).toBeUndefined();
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });

    it("threads each level's tags down: a grandchild records the middle row's tags too", async () => {
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-3level-stack-tags-'));
      try {
        const grandPath = join(tmpdirPath, 'Grand.nested.template.json');
        writeFileSync(grandPath, JSON.stringify(topicTemplate()));
        const midPath = join(tmpdirPath, 'Mid.nested.template.json');
        writeFileSync(
          midPath,
          JSON.stringify(
            template({
              Grand: {
                Type: 'AWS::CloudFormation::Stack',
                Properties: { TemplateURL: 'u' },
                Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
              },
            })
          )
        );
        mockSynthesize.mockResolvedValue({
          stacks: [
            {
              ...stackInfo(
                'P',
                template({
                  Mid: {
                    Type: 'AWS::CloudFormation::Stack',
                    Properties: { TemplateURL: 'u', Tags: [{ Key: 'tier', Value: 'mid' }] },
                  },
                })
              ),
              tags: { team: 'root' },
              nestedTemplates: { Mid: midPath },
            },
          ],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
        });
        const midArn = 'arn:aws:cloudformation:us-east-1:123:stack/Mid/uuid';
        const grandArn = 'arn:aws:cloudformation:us-east-1:123:stack/Grand/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Mid', midArn]]),
          nested: new Map([
            [
              'Mid',
              {
                stackName: midArn,
                physicalId: midArn,
                resources: new Map([['Grand', grandArn]]),
                nested: new Map([
                  [
                    'Grand',
                    {
                      stackName: grandArn,
                      physicalId: grandArn,
                      resources: new Map([['Topic', 'topic-arn']]),
                      nested: new Map(),
                    },
                  ],
                ]),
              },
            ],
          ]),
        });
        mockReadDeployedStackTags.mockResolvedValue({ team: 'root' });
        mockGetState.mockImplementation(async (stack: string) =>
          stack === 'P~Mid'
            ? {
                state: {
                  version: 13,
                  stackName: 'P~Mid',
                  region: 'us-east-1',
                  resources: {},
                  outputs: {},
                  lastModified: 0,
                  nestedStackTags: { Grand: { stale: 'x' } },
                },
                etag: '"e"',
              }
            : null
        );
        const stackRow = (tags: unknown) => ({
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'u', Tags: tags },
        });
        mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) => {
          if (args[1] === 'P') return { Resources: { Mid: stackRow([{ Key: 'tier', Value: 'mid' }]) } };
          if (args[1] === midArn) return { Resources: { Grand: stackRow([{ Key: 'g', Value: '1' }]) } };
          return { Resources: {} };
        });

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(savedTags('P~Mid~Grand')).toEqual([
          { Key: 'own', Value: 'mine' },
          { Key: 'team', Value: 'root' },
          { Key: 'tier', Value: 'mid' },
          { Key: 'g', Value: '1' },
        ]);
        expect(savedNestedStackTags('P')).toEqual({ Mid: { team: 'root', tier: 'mid' } });
        const savedP = (
          mockSaveState.mock.calls as unknown as [string, string, StackState][]
        ).find((c) => c[0] === 'P')![2];
        expect(
          nestedRowsNeedingTagRun(
            expectedNestedStackTags(
              template({
                Mid: {
                  Type: 'AWS::CloudFormation::Stack',
                  Properties: { TemplateURL: 'u', Tags: [{ Key: 'tier', Value: 'mid' }] },
                },
              }),
              { team: 'root' }
            ),
            savedP
          ).size
        ).toBe(0);
        expect(savedNestedStackTags('P~Mid')).toEqual({
          Grand: { team: 'root', tier: 'mid', g: '1' },
        });
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });

    it("records a nested child's resources with its parent's tags plus its row's LITERAL ones, never a value CloudFormation resolved", async () => {
      const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-stack-tags-'));
      try {
        const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
        writeFileSync(childTemplatePath, JSON.stringify(topicTemplate()));
        const tmpl = template({
          Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
        });
        mockSynthesize.mockResolvedValue({
          stacks: [
            { ...stackInfo('P', tmpl), tags: { team: 'synth' }, nestedTemplates: { Child: childTemplatePath } },
          ],
        });
        mockHasProvider.mockImplementation((t: string) => t !== 'AWS::CloudFormation::Stack');
        mockGetProvider.mockReturnValue({
          import: vi.fn(async () => ({ physicalId: 'topic-arn', attributes: {} })),
        });
        const childArn = 'arn:aws:cloudformation:us-east-1:123:stack/Child/uuid';
        mockGetCfnResourceTree.mockResolvedValue({
          stackName: 'P',
          physicalId: 'P',
          resources: new Map([['Child', childArn]]),
          nested: new Map([
            [
              'Child',
              {
                stackName: childArn,
                physicalId: childArn,
                resources: new Map([['Topic', 'topic-arn']]),
                nested: new Map(),
              },
            ],
          ]),
        });
        mockReadDeployedStackTags.mockResolvedValue({ team: 'parent', secret: 'parent-value' });
        mockReadDeployedTemplate.mockImplementation(async (...args: unknown[]) =>
          args[1] === childArn
            ? { Resources: {} }
            : {
                Parameters: { Secret: { Type: 'String', NoEcho: true } },
                Resources: {
                  Child: {
                    Type: 'AWS::CloudFormation::Stack',
                    Properties: {
                      TemplateURL: 'u',
                      Tags: [
                        { Key: 'row', Value: 'child' },
                        { Key: 'secret', Value: { Ref: 'Secret' } },
                        { Key: 'dyn', Value: '{{resolve:secretsmanager:s}}' },
                      ],
                    },
                  },
                },
              }
        );

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        expect(mockReadDeployedStackTags.mock.calls.map((c) => c[1])).toEqual(['P']);
        expect(savedTags('P~Child')).toEqual([
          { Key: 'own', Value: 'mine' },
          { Key: 'team', Value: 'parent' },
          { Key: 'row', Value: 'child' },
        ]);
        expect(savedNestedStackTags('P')).toEqual({ Child: { team: 'parent', row: 'child' } });
        expect(savedNestedStackTags('P~Child')).toBeUndefined();
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });
  });
});

describe('cdkd import --help text (issue #1664)', () => {
  const help = () => createImportCommand().helpInformation();

  it('never describes a tag walk / tag-import anywhere in the help', () => {
    expect(help()).not.toMatch(/aws:cdk:path|tag-import|tag-based|tag-resolved|by tag\b/i);
  });

  it("states auto mode's real resolution order (physical name, then DescribeStackResources)", () => {
    const text = help();
    expect(text).toMatch(/physical-name property/);
    expect(text).toMatch(/DescribeStackResources/);
    expect(text.indexOf('physical-name property')).toBeLessThan(text.indexOf('DescribeStackResources'));
  });

  it('describes --auto as auto-resolving the rest, not tag-importing it', () => {
    const autoOption = createImportCommand()
      .options.find((o) => o.long === '--auto');
    expect(autoOption?.description).toMatch(/auto-resolve/);
    expect(autoOption?.description).not.toMatch(/tag/i);
  });

  it('describes --record-resource-mapping without the tag vocabulary', () => {
    const opt = createImportCommand()
      .options.find((o) => o.long === '--record-resource-mapping');
    expect(opt?.description).toMatch(/auto-resolution/);
    expect(opt?.description).not.toMatch(/tag/i);
  });
});

describe('cdkd import: stack selection (go-to-k/cdkd#3507)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockVerifyBucketExists.mockReset();
    mockVerifyBucketExists.mockResolvedValue();
    mockSynthesize.mockReset();
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(null);
    mockAcquireLock.mockReset();
    mockAcquireLock.mockResolvedValue(true);
    mockSaveState.mockReset();
    mockSaveState.mockResolvedValue('"new-etag"');
    errorSpy.mockReset();
    infoSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.clearAllMocks();
  });

  const expectNoStateTouched = (): void => {
    expect(mockAcquireLock).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
  };

  const errorText = (): string => errorSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
  const synthesized = (
    stacks: ReturnType<typeof stackInfo>[]
  ): { stacks: ReturnType<typeof stackInfo>[] } => ({ stacks });
  const other = (): ReturnType<typeof stackInfo> => stackInfo('Other', template({}));

  it('fails with the synthesis error when a Stage failed to load, before any state read', async () => {
    for (const args of [['import'], ['import', 'Other']]) {
      errorSpy.mockClear();
      mockSynthesize.mockRejectedValue(
        stageLoadError('MyStage', 'ENOENT reading assembly-MyStage/manifest.json')
      );

      await expect(runImport(args)).rejects.toThrow('process.exit-mock');

      expect(exitSpy, args.join(' ')).toHaveBeenCalledWith(1);
      expect(errorText()).toContain(
        'Stage MyStage failed to load: ENOENT reading assembly-MyStage/manifest.json'
      );
      const infoText = infoSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
      expect(infoText).not.toContain('Target stack:');
      expectNoStateTouched();
    }
  });

  it('control: the single-stack auto-pick selects the stack', async () => {
    mockSynthesize.mockResolvedValue(synthesized([other()]));

    await runImport(['import']).catch(() => undefined);

    expect(errorText()).not.toContain('refusing');
    const infoText = infoSpy.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(infoText).toContain('Target stack: Other');
  });

  it('names the argument and the available stacks when nothing matched', async () => {
    mockSynthesize.mockResolvedValue(synthesized([other()]));

    await expect(runImport(['import', 'Nope'])).rejects.toThrow('process.exit-mock');

    expect(errorText()).toContain('No stacks matching Nope found in assembly. Available: Other');
    expect(errorText()).not.toContain('is not a wildcard');
  });

  it('refuses a zero-stack app before the selection chain, with and without an argument', async () => {
    mockSynthesize.mockResolvedValue(synthesized([]));

    await expect(runImport(['import'])).rejects.toThrow('process.exit-mock');
    expect(errorText()).toContain('No stacks found in assembly');
    expect(errorText()).not.toContain('Multiple stacks found');

    errorSpy.mockClear();
    await expect(runImport(['import', 'MyStage/MyStack'])).rejects.toThrow('process.exit-mock');
    expect(errorText()).toContain(
      'No stacks matching MyStage/MyStack found in assembly. The assembly has no stacks'
    );
    expectNoStateTouched();
  });

  it('says import matches exactly when the argument looks like a wildcard', async () => {
    mockSynthesize.mockResolvedValue(
      synthesized([{ ...stackInfo('MyStage-Api', template({})), displayName: 'MyStage/Api' }])
    );

    await expect(runImport(['import', 'MyStage/*'])).rejects.toThrow('process.exit-mock');

    expect(errorText()).toContain(
      'No stacks matching MyStage/* found in assembly. Available: MyStage-Api (MyStage/Api). ' +
        "cdkd import matches a stack name exactly, so '*' is not a wildcard here"
    );
    expectNoStateTouched();
  });

  it('lists every stack with its display path when several remain and none was named', async () => {
    mockSynthesize.mockResolvedValue(
      synthesized(
        [other(), { ...stackInfo('MyStage-Api', template({})), displayName: 'MyStage/Api' }])
    );

    await expect(runImport(['import'])).rejects.toThrow('process.exit-mock');

    expect(errorText()).toContain(
      'Multiple stacks found: Other, MyStage-Api (MyStage/Api). ' +
        'Specify the stack name as a positional argument.'
    );
  });

  it('control: an argument naming a surviving stack proceeds past selection', async () => {
    mockSynthesize.mockResolvedValue(synthesized([other()]));

    await runImport(['import', 'Other', '--yes']).catch(() => undefined);

    expect(infoSpy.mock.calls.map((c) => String(c[0]))).toContain('Target stack: Other (us-east-1)');
    expect(errorText()).not.toContain('found in assembly');
  });

  describe('a failed context lookup (go-to-k/cdkd#5807)', () => {
    const arrange = (): void => {
      mockSynthesize.mockResolvedValue({
        stacks: [
          other(),
          {
            ...stackInfo('Asking', template({})),
            messages: [{ level: 'error', path: '/Asking', message: 'AccessDenied' }],
          },
        ],
        failedLookups: [{ key: 'ssm:k', error: 'AccessDenied' }],
      });
    };

    it('refuses the stack that asked, before the lock', async () => {
      arrange();

      await expect(runImport(['import', 'Asking', '--yes'])).rejects.toThrow('process.exit-mock');

      expect((mockSynthesize.mock.calls[0] as unknown[])[0]).toMatchObject({
        failedLookupsCheckedByCaller: true,
      });
      expect(errorText()).toContain('Context lookup failed: ssm:k: AccessDenied');
      expectNoStateTouched();
      expect(mockGetState).not.toHaveBeenCalled();
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('Target stack:');
    });

    it('proceeds for a stack that did not ask', async () => {
      arrange();

      await runImport(['import', 'Other', '--yes']).catch(() => undefined);

      expect(infoSpy.mock.calls.map((c) => String(c[0]))).toContain(
        'Target stack: Other (us-east-1)'
      );
      expect(errorText()).not.toContain('Context lookup failed');
    });
  });
});
