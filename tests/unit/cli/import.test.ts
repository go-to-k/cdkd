import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
/**
 * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275): the confirmation
 * prompt this file drives now REFUSES a non-interactive stdin
 * (`CdkdError` / `NON_INTERACTIVE_CONFIRM`, from the shared
 * `confirmOrRefuse` helper) instead of hanging on a `question` an EOF stdin
 * can never settle. Vitest's stdin is NOT a TTY, so every case that exercises
 * the PROMPT has to present as interactive; the refusal cases set it back.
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
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
// Type-only import — erased at runtime, so it does NOT trigger the
// `vi.mock('../../../src/cli/commands/retire-cfn-stack.js', ...)` factory
// below. Re-typing the hoisted `mockGetCfnResourceTree` spy against the
// real `CfnStackResourceTree` interface keeps the mock and source in
// sync — drift between the mocked tree shape and the real interface
// would otherwise surface as a runtime crash only when a test exercises
// a yet-unmocked field.
import type { CfnStackResourceTree } from '../../../src/cli/commands/retire-cfn-stack.js';
import { CdkToolkitBucketMissingError } from '../../../src/assets/cdk-toolkit-bucket.js';

const errorSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
// go-to-k/cdkd#7590: the undeclared-property pre-flight's live registry read.
// No default (`mockReset: true`): an unset mock resolves `undefined`, a schema
// that cannot be read, which refuses nothing.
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
  // No cdk.json "tags" (go-to-k/cdkd#6909).
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => 'cdk-out'),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

// Issue #1002 PR 2 — the import command consults the asset-redirect resolver
// right after stack selection. Most tests use fixture stacks with no asset
// manifest, so the default resolver reports "no redirect"; the rewrite-wiring
// test overrides it with a real §6 mapping table (rewriteTemplateAssetReferences
// stays REAL via the importOriginal spread).
const { mockCreateAssetRedirectResolver } = vi.hoisted(() => ({
  mockCreateAssetRedirectResolver: vi.fn(() => async (): Promise<unknown> => undefined),
}));
vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/asset-redirect.js')>()),
  createAssetRedirectResolver: mockCreateAssetRedirectResolver,
  // Read only by a LegacyStackSynthesizer stack's parameter binder (#6421):
  // the redirect resolver above is mocked whole.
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

// Mock AWS clients. The `sts` field is needed by
// IntrinsicFunctionResolver.getAccountInfo (run during the
// post-import property resolution pass for issue #328) — without it
// the resolver throws on the first `Fn::GetAtt` that needs an ARN
// constructed from accountId/region/partition (e.g. Lambda Permission's
// FunctionName). `getAwsClients` returns the same shape `AwsClients`
// produces.
const stsSend = vi.hoisted(() =>
  vi.fn(async () => ({ Account: '123456789012' }))
);
// SecretsManager send for the import-time property resolution pass — a
// `{{resolve:secretsmanager:...}}` in an imported resource's Properties fetches
// through here. Defaults to a benign value; the redaction test overrides it.
const smSend = vi.hoisted(() => vi.fn(async () => ({ SecretString: 'unused-default' })));
// SSM send for `resolveParameters`' `AWS::SSM::Parameter::Value<...>` default
// lookup (issue #2321's retry re-enters that method, so the SSM arm is live on
// the import path). `clientsForRegion` returns this ambient double unchanged —
// it has no `withRegion`, which that method's first reuse arm handles — so an
// absent `ssm` key would surface as a TypeError rather than as the
// `GetParameter` rejection production actually raises. Defaults to resolving;
// the fallback-arm case overrides it to reject.
const ssmSend = vi.hoisted(() =>
  vi.fn(async () => ({ Parameter: { Value: 'ssm-resolved-value' } }))
);
// `DescribeStacks` for the deployed-parameter comparison (issue #2854). The
// retire / tree / resource-map callers are mocked at the module level below,
// so this is the ONLY CloudFormation `send` the command makes in this file.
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

// go-to-k/cdkd#6840: the template CloudFormation last deployed, which a
// migration records properties from. Defaults to a template holding NONE of
// the synthesized resources, so every resource keeps its synthesized
// properties -- the shape every pre-#6840 test here was written against -- and
// the overlay itself stays REAL.
const mockReadDeployedTemplate = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ Resources: {} }))
);
// go-to-k/cdkd#6887: the stack tags the migrated CloudFormation stack holds.
// Defaults to none, so a migration merges nothing -- the shape every
// pre-#6887 test here was written against.
const mockReadDeployedStackTags = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<Record<string, string>>>(async () => ({}))
);
vi.mock('../../../src/cli/commands/import/deployed-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/import/deployed-properties.js')>()),
  readDeployedTemplate: mockReadDeployedTemplate,
  readDeployedStackTags: mockReadDeployedStackTags,
}));
// go-to-k/cdkd#6887: the stack-tag merge with every non-nested, schema'd type
// taking a `Tags` list (no DescribeType call); the merge itself is the REAL
// `applyStackTags`. A stack with no stack tags merges nothing.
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

// Steps 1-3 of the retirement (the Retain update) and step 4 (DeleteStack),
// split so the import writes state between them (issue #4873).
const mockPrepareRetirement = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ outcome: string; templateUpdated?: boolean }>>()
);
const mockDeleteRetiredStack = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<void>>()
);
// Mock for the recursive tree walker added in PR for issue #464. Typed
// directly against the real `CfnStackResourceTree` interface (imported
// type-only above) so any drift between the source shape and what tests
// stub here is caught at compile time. Every test that doesn't exercise
// nested-stack rows can rely on the default empty-tree return wired up
// in `beforeEach` below (the import.ts dispatch loop only fires
// nested-stack short-circuit logic when `tree.nested.size > 0`, so an
// empty Map keeps the existing test surface unchanged).
const mockGetCfnResourceTree = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<CfnStackResourceTree>>()
);
// Auto mode consults CloudFormation before the per-provider lookups (#1128).
// Defaults to `null` ("no CFn stack of that name") in `beforeEach`, which is
// the shape every pre-#1128 test was implicitly written against.
const mockTryGetCfnResourceMap = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ resources: Map<string, string>; stackId?: string } | null>>()
);
vi.mock('../../../src/cli/commands/retire-cfn-stack.js', async () => {
  // Pull the real module's `NESTED_STACK_RESOURCE_TYPE` constant via
  // `vi.importActual` so the test mock can't silently drift from the
  // production value — any change to the constant in retire-cfn-stack.ts
  // is automatically reflected here.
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
const mockSaveState = vi.fn<(...args: unknown[]) => Promise<string>>();
// go-to-k/cdkd#5064: the stack-instance id assigned on an import's first write.
const mockStackInstanceIdForFirstWrite = vi.fn<(...args: unknown[]) => Promise<string>>(async () => '00000000-0000-4000-8000-000000000000');
// go-to-k/cdkd#6170: the write-ahead sibling an import reads before resolving.
const mockPeekStackInstanceSibling = vi.fn<
  (...args: unknown[]) => Promise<{ stackInstanceId: string; stackIdFromInstance: boolean } | null>
>();
// go-to-k/cdkd#4523: the import marks its ids on the rollback journal first.
const mockMarkRollbackJournalImported = vi.fn<(...args: unknown[]) => Promise<string[]>>();
// go-to-k/cdkd#4705: the stack registry the import claims after writing.
const registry = vi.hoisted(() => ({
  getRegistryMarker: vi.fn(async () => null),
  claimRegistryMarker: vi.fn(async () => 'claimed' as const),
  listTopLevelPrefixes: vi.fn(async () => [] as string[]),
}));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    prefix: 'cdkd',
    destroyClient: vi.fn(),
    verifyBucketExists: mockVerifyBucketExists,
    getState: mockGetState,
    saveState: mockSaveState,
    stackInstanceIdForFirstWrite: mockStackInstanceIdForFirstWrite,
    peekStackInstanceSibling: mockPeekStackInstanceSibling,
    markRollbackJournalImported: mockMarkRollbackJournalImported,
    getRegistryMarker: registry.getRegistryMarker,
    claimRegistryMarker: registry.claimRegistryMarker,
    listTopLevelPrefixes: registry.listTopLevelPrefixes,
  })),
}));

const mockAcquireLock = vi.fn<() => Promise<boolean>>();
// Issue #2170: production calls `getLockInfo` to name the holder. Without it
// on the mock the call THREW, the best-effort catch swallowed it, and the
// assertion below still matched the degraded wording — so the test certified
// nothing about this change.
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

// Provider registry: hoisted spies so each test can configure has/get + provider.import.
const mockHasProvider = vi.hoisted(() => vi.fn<(t: string) => boolean>());
const mockGetProvider = vi.hoisted(() => vi.fn<(t: string) => unknown>());
// import.ts routes through `getProviderFor`, both for `provider.import()`
// (whose `provisionedBy` it records, go-to-k/cdkd#4706) and for the
// observed-properties capture (#614). The default implementation wraps the
// get-by-type mock so test fixtures stay declarative.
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

// readline confirmation prompt — scriptable via readlineQuestion.mockResolvedValue.
const readlineQuestion = vi.hoisted(() => vi.fn<(p: string) => Promise<string>>());
const readlineClose = vi.hoisted(() => vi.fn());
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question: readlineQuestion,
    close: readlineClose,
  })),
}));

// The real ELBv2 provider's by-name lookup (go-to-k/cdkd#3937), with its own
// SDK client mocked: the import command reaches it with no stack scope.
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
  // When parseAsync is called directly on the import command (vs through the
  // parent program), the leading 'import' would be treated as the [stack]
  // positional arg. Drop it so the test args read naturally as the user
  // would type them.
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
    dependencyNames: [],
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
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(null);
    mockSaveState.mockReset();
    mockSaveState.mockResolvedValue('"new-etag"');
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
    // Default routing for the #614 observed-properties pass: every
    // resource type proxies through the test's `mockGetProvider` mock and
    // is recorded as SDK-managed (matches every test's expectation).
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
    // Default: no CloudFormation stack of that name, so auto mode falls
    // straight through to the per-provider lookups — the behavior every
    // pre-#1128 test in this file was written against.
    mockTryGetCfnResourceMap.mockReset();
    mockTryGetCfnResourceMap.mockResolvedValue(null);
    mockReadDeployedTemplate.mockReset();
    mockReadDeployedTemplate.mockResolvedValue({ Resources: {} });
    mockReadDeployedStackTags.mockReset();
    mockReadDeployedStackTags.mockResolvedValue({});
    cfnSend.mockReset();
    // Default: the cdkd-NATIVE answer — no CloudFormation stack of that name —
    // so every test not about issue #2854 keeps its pre-#2854 path. A
    // `{ Parameters: [] }` default would make every declared parameter
    // divergent and route those tests through ARM 4 instead of the arm they fence.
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
    // Restored EXPLICITLY rather than left to `mockClear`: the fallback-arm
    // case replaces the implementation with a rejection, and `mockClear` keeps
    // implementations (only `mockReset` drops them, which would leave a bare
    // `vi.fn()` returning `undefined` and break the readback below).
    ssmSend.mockReset();
    ssmSend.mockImplementation(async () => ({ Parameter: { Value: 'ssm-resolved-value' } }));
    // Reset the IntrinsicFunctionResolver's cached account info so each
    // test starts from a clean slate (otherwise the cache survives
    // across tests and a later test's region override wouldn't reset).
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
    // Override resolveApp to return undefined (no cdk.json).
    const cl = await import('../../../src/cli/config-loader.js');
    (cl.resolveApp as unknown as { mockReturnValueOnce: (v: undefined) => void }).mockReturnValueOnce(undefined);

    await expect(runImport(['import'])).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/requires a CDK app/);
  });

  // Issue #2161: `acquireLock` reports contention by RESOLVING false (not
  // throwing). Import must refuse rather than write state under the foreign
  // lock and then release it. Fences the `!acquired` check.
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
    // The LOCK error surfaced (not some other abort).
    const importMsg = String(errorSpy.mock.calls[0]?.[0] ?? '');
    expect(importMsg).toMatch(/Could not acquire lock/);
    // The holder is NAMED and the command is QUALIFIED (issue #2170) -- the
    // bare `/Could not acquire lock/` above was true before this change too.
    expect(importMsg).toContain('held by other@host:1');
    // `--state-bucket` is what `recovery` supplies; `--stack-region` does NOT,
    // so asserting only the region left `recovery: {...}` droppable — the
    // probe for that came back green until this line named the bucket.
    expect(importMsg).toMatch(/cdkd force-unlock \S+ --stack-region \S+ --state-bucket test-bucket/);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(mockReleaseLock).not.toHaveBeenCalled();
  });

  // go-to-k/cdkd#7580: CloudFormation's IMPORT change set refuses a resource
  // missing a schema-required top-level property (measured: an instance
  // profile without `Roles` FAILED `Required property [Roles] not found`), so
  // `cdkd import` refuses it too, instead of recording a definition a later
  // rollback revert reads as "no roles".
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
      // Undecided before the dispatch, so the resource WAS read.
      expect(providerImport).toHaveBeenCalledTimes(1);
      expect(mockSaveState).not.toHaveBeenCalled();

      // Control: the condition selecting the list imports and writes state.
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

  // go-to-k/cdkd#7590: CloudFormation's resource import refuses a template
  // declaring a top-level property the type does not have, as its change sets
  // do (#7573), so `cdkd import` refuses it too instead of recording a key the
  // next `cdkd deploy` of the template refuses.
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
      // Undecided before the dispatch, so the resource WAS read.
      expect(providerImport).toHaveBeenCalledTimes(1);
      expect(mockSaveState).not.toHaveBeenCalled();

      // Control: the condition selecting AWS::NoValue leaves the key absent,
      // which CloudFormation accepts.
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', withCondition(false))] });
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockSaveState).toHaveBeenCalledTimes(1);
    });

    it('imports an Fn::If key whose condition the resolution could not evaluate', async () => {
      // The evaluation throws, so no verdict is recorded: the condition stays
      // undecided, and it may select AWS::NoValue, which CloudFormation accepts.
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

    // No --resource overrides → auto / whole-stack mode → destructive →
    // --force required.
    await expect(runImport(['import', '--app', 'x'])).rejects.toThrow();
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/State already exists.*--force/);
    expect(errorSpy.mock.calls[0]?.[0]).toMatch(/--resource '<id>'='<physicalId>'/);
  });

  it('names no payload stack name, region or logical id beside --force / --resource on the state-exists, unknown-override and overwrite refusals (go-to-k/cdkd#4226)', async () => {
    // Each refusal carries `--force` or opens with `--resource`. Pre-fix the
    // assembly's stack name sat inside cdkd's own `'...'`, the region bare, the
    // `<id>` / `<physicalId>` holes bare, and every template logical id raw in
    // `Available IDs:`. Driven with each payload family in each role.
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
      // State already exists: the stack name, then the region.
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
      // Unknown override: a template logical id, then the stack name.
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
      // Selective overwrite: a listed id that is already in state.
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
    // Issue #1652: state records what AWS actually holds for the adopted
    // resource (the CDK bootstrap bucket), NOT the rewritten value — so the
    // next `cdkd deploy` diff sees a real change and issues the corrective
    // UPDATE instead of classifying NO_CHANGE and leaving the live resource
    // pointing at CDK bootstrap storage forever.
    expect(state.resources['MyBucket']!.properties['DataUrl']).toBe(`s3://${cdkBucket}/k.zip`);
    // The deploy-side template IS still rewritten in place (that is what
    // makes assets resolve against cdkd storage) — only the state snapshot
    // is taken beforehand.
    expect(
      (tmpl.Resources['MyBucket']!.Properties as Record<string, unknown>)['DataUrl']
    ).toBe(`s3://${cdkdBucket}/k.zip`);
    // And the user is told why the next deploy will show a change.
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
    // #1652's reason: state holds what a CloudFormation-deployed resource
    // holds, so the next deploy repoints it to cdkd storage.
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

  // The rewrite walks Parameters too, and `resolveImportedProperties` binds a
  // Parameter's `Default` before resolving `{Ref: …}` in a resource. So passing
  // the REWRITTEN template to that call instead of the pre-rewrite snapshot
  // re-injects the cdkd bucket into state through the parameter — invisible to
  // a fixture whose asset reference is a literal string. Legacy CDK templates
  // carry exactly this shape (`AssetParameters<hash>S3Bucket`), so this pins
  // the argument rather than the property.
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
    // The deploy-side template's Parameter IS rewritten, as for any other
    // reference — only the state snapshot predates it.
    expect(tmpl.Parameters!['AssetParametersaaaa1111S3Bucket']!.Default).toBe(cdkdBucket);
  });

  it('persists the {{resolve:...}} expression, not the plaintext, for an imported secret property (GHSA fix)', async () => {
    // `cdkd import` resolves intrinsics in the imported resource's Properties so
    // state carries concrete values — but a {{resolve:secretsmanager:...}}
    // reference must persist as the EXPRESSION, never the fetched plaintext
    // (the same disclosure class the deploy path fixes).
    const secretPlaintext = 'imported-super-secret';
    // The payload must be valid JSON because the reference names a JSON_KEY.
    // With a bare string the resolver REFUSES the reference, `resolveImported-
    // Properties` catches it and persists the RAW template shape — which equals
    // the redacted form, so every assertion below passed while redaction never
    // ran at all. The `expect(smSend).toHaveBeenCalled()` guard did not catch
    // that: the fetch DID happen, it was the parse after it that refused.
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
    // Non-vacuity guard: the reference must have RESOLVED, not merely been
    // fetched. The raw form equals the redacted form, so anything that leaves
    // the intrinsic unresolved satisfies the assertions below without redaction
    // running — and a refusal AFTER the fetch does exactly that, which is why
    // asserting the fetch alone was not enough.
    expect(smSend).toHaveBeenCalled();
    expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
      'Failed to resolve intrinsics in Properties'
    );

    const details = state.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>;
    // The secret member holds the expression; the public sibling is untouched.
    // With the fetch proven above, the only path back to the expression is
    // redaction of the resolved plaintext.
    expect(details['client_secret']).toBe(secretExpr);
    expect(details['client_id']).toBe('public-id');
    // Hard invariant: the plaintext appears NOWHERE in the persisted state.
    expect(JSON.stringify(state)).not.toContain(secretPlaintext);
  });

  it('keeps each imported leaf on ITS OWN expression when two references share a value (#1910)', async () => {
    // `cdkd import` was the fourth sibling writer passing no position source:
    // two references resolving to one value collapsed onto whichever the
    // resolver recorded last, so the freshly imported state disagreed with the
    // template at one leaf and the very next `cdkd deploy` reported a change.
    const secretPlaintext = 'imported-super-secret';
    // TWO DISTINCT secrets that happen to hold the same value — a shared
    // password rotated into two places. Distinct ids rather than two version
    // stages of one id on purpose: the resolver resolves a stage-qualified
    // reference off the same fetch, so a stage pair yields ONE call and the
    // second leaf would silently stay raw, making the assertion vacuous.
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
    // Non-vacuity guards. The call COUNT alone is not enough and is the same
    // class as the bug fixed above: a refusal AFTER the fetch keeps the count
    // at 2 and still leaves both leaves raw, which equals the expected values.
    // So assert the count (both references were reached) AND that neither
    // resolution was refused.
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
      // go-to-k/cdkd#7402: the deployed location, so a child the code changed
      // since is an UPDATE the next deploy runs (as the next cdk deploy would).
      expect(parent[2].resources['Child']!.properties['TemplateURL']).toBe('deployed-url');
      expect(child[2].resources['ChildPolicy']!.properties['Description']).toBe('deployed');
      // The child's dispatch reads the deployed definition too.
      const childCall = childImport.mock.calls.find((c) => c[0].logicalId === 'ChildPolicy');
      expect(childCall![0].properties['Description']).toBe('deployed');
      // Every child id is CloudFormation's: `--resource` is root-scoped (#6841).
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
      // A read after the Retain update sees cdkd's injected policies.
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

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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
      // NewQ has no CloudFormation id: the provider finds it by its name.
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

      await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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
      // Its lock is held, so the walk stops there, after Child was saved (an
      // unreadable template stops the run before any write, #7592).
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
      // The new row has no CloudFormation id: the provider finds it by its name.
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
      // A re-read of a record returns what was last saved for it.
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
        // Written first with it, then re-saved without it, under the run's lock.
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
        // Never written with it: no rewrite after the walk is needed.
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
    /**
     * P passes `rowValue` into Child's `Fed` (and Child passes `Fed` on to
     * Grand's `Fed` when `grandchild`). The deepest stack's code reads `Fed`
     * where CloudFormation deployed a literal, holds a deployed-only row named
     * from it (blocked: it reads a resource no template declares), and a row
     * reading it on both sides, bound to its `Default`.
     */
    interface SetupOptions {
      grandchild?: boolean;
      goneFails?: boolean;
      /** The DEPLOYED parent rows pass a plain value: only the code passes the secret. */
      deployedPlain?: boolean;
      /** The parent row's whole `Parameters`, in place of `{ Fed: rowValue }`. */
      rowParameters?: unknown;
      /** The code dropped `Fed` and every read of it; only the deployed child declares it. */
      synthDropsFed?: boolean;
      /** The child passes `Fed` on to Grand only on an `Fn::If` branch its condition drops. */
      childRowOff?: boolean;
      /** ...and that condition reads a child parameter the parent passes (bound to its `Default` here). */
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
      // The deploy takes the branch the condition selects: 'plain' here.
      ['a NoEcho parameter on the Fn::If branch the condition drops', { 'Fn::If': ['Off', { Ref: 'Pw' }, 'plain'] }, false],
      // Secret for the overlay and the id, but positioned only as the deploy
      // positions it (review round 1): neither of these is.
      ['a dynamic reference', '{{resolve:secretsmanager:db:SecretString:password}}', false],
      ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, false],
    ])('treats the child parameter as NoEcho when the row passes %s', async (_label, rowValue, positioned) => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-'));
      try {
        setup(dir, rowValue);
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        const child = lastSaved('P~Child');
        // #7431 one level down: the deployed literal never reaches state.
        expect(JSON.stringify(child)).not.toContain(SECRET);
        // The synthesized bag is recorded (bound to the parameter's Default),
        // masked at the position reading it where the deploy positions it.
        expect(child['Sink']!['properties']).toEqual({
          Name: '/n',
          Type: 'String',
          Value: positioned ? '***' : 'bound-default',
        });
        expect(printed()).toContain('the synthesized properties read a NoEcho value at Value');
        // #7422 one level down: the deployed-only row's id is printed masked.
        expect(printed()).not.toContain(SECRET);
        expect(printed()).toContain('Gone');
        // The positional arm: the bound value is masked at its position, or
        // left for the deploy, which writes no stale `***` it reads back.
        expect(child['Both']!['properties']).toEqual({
          Name: '/n',
          Type: 'String',
          Value: positioned ? '***' : 'x-bound-default',
        });
        expect(child['Both']!['noEchoLeaves']).toEqual(positioned ? [['Value']] : []);
        // The nested row records no `Outputs.<Key>`: the import's positional
        // arm keeps the deploy's attribute rule only while this holds.
        expect(lastSaved('P')['Child']!['attributes'] ?? {}).toEqual({});
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('keeps the overlay refused, and the failed import\'s text masked, when an adoptable removed row fails to import', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7449-fails-'));
      try {
        setup(dir, { Ref: 'Pw' }, { goneFails: true });
        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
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
        // The import binds Stage to its Default; the deploy, to what P passes.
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
        // The deployed overlay applies: the next deploy sends the code's value.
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

      // go-to-k/cdkd#7402: read before the Retain update, so nothing is written.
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
    // The recursive `--migrate-from-cloudformation` child walk reads each
    // nested template from its own file and applies the same §7 rewrite, so
    // it needs the same pre-rewrite state snapshot as the root walk.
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
      // Named rather than inline so the DESIRED side is inspectable below:
      // `provider.import()` receives the child's REWRITTEN properties, which is
      // the half a state-only assertion cannot see.
      // The parameter is DECLARED (not `async () =>`) so `mock.calls` carries a
      // 1-tuple: an argument-less mock types its calls as `[]`, and indexing
      // `[0]` is then a compile error `vp run test` alone would not surface.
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

      // BOTH polarities. The assertion above alone passes if the child rewrite
      // is deleted outright — which would silently break child asset
      // resolution, the thing the rewrite exists for. So also pin that the
      // child TEMPLATE (what `provider.import()` and the next deploy consume)
      // WAS rewritten to the cdkd bucket. The two must disagree; that
      // disagreement IS the fix.
      const childImportCall = childProviderImport.mock.calls.find(
        (c) => c[0].logicalId === 'ChildPolicy'
      );
      expect(childImportCall).toBeDefined();
      expect(childImportCall![0].properties['DataUrl']).toBe(`s3://${cdkdBucket}/k.zip`);

      // The per-CHILD notice, not just the root one. Under
      // --migrate-from-cloudformation the assets can live entirely in nested
      // children, so the root count is 0 and the root notice never fires —
      // which would leave the user with unexplained UPDATEs on the next
      // deploy. Without this assertion, deleting the whole child notice block
      // leaves every test green.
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
    // The nested-stack row is adopted without a provider, so it takes the
    // `sdk` fallback: `cc-api` would make the next deploy route the stack row
    // to Cloud Control. The child walk imports through the same routing.
    const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-layer-'));
    try {
      const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          Resources: {
            Target: { Type: 'AWS::ApplicationAutoScaling::ScalableTarget', Properties: { MaxCapacity: 1, MinCapacity: 0, ResourceId: 'table/t', ScalableDimension: 'dynamodb:table:WriteCapacityUnits', ServiceNamespace: 'dynamodb' } },
            // go-to-k/cdkd#8468: the child's own decided condition drops the
            // key from the route, as its deploy resolves it.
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

      // go-to-k/cdkd#8468: the child's existing record is the route's baseline.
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
    // The documented remedy for a record an earlier `cdkd import` wrote.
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
    // An unlisted record is left as it was.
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

    // The destination resolves to AWS::NoValue under the decided condition, so
    // the route sees no Snowflake key, and the record is the routing baseline.
    expect(mockGetProviderFor).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'AWS::KinesisFirehose::DeliveryStream',
        properties: { DeliveryStreamName: 's' },
        previousProperties: prior,
        provisionedBy: 'sdk',
      })
    );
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

  // Issue #2161: the NESTED-child acquire (import.ts:1936) has its own
  // `!acquired` check. Here the root acquire succeeds but the child's returns
  // false — import must refuse the child rather than write its state and
  // release the foreign child lock. Fences the child-side check independently
  // of the top-level one above.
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
      // Root acquire succeeds; the CHILD acquire reports contention.
      mockAcquireLock.mockReset();
      mockAcquireLock.mockResolvedValueOnce(true).mockResolvedValue(false);

      await expect(
        runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
      ).rejects.toThrow();

      // The child state was NOT written under the foreign child lock, and the
      // child's lock was NOT released.
      const childSave = mockSaveState.mock.calls.find((c) => (c as unknown[])[0] === 'P~Child');
      expect(childSave).toBeUndefined();
      expect(mockReleaseLock).not.toHaveBeenCalledWith('P~Child', expect.anything());
      // POSITIVE markers so the fence cannot go inert on a fixture change: the
      // CHILD acquire was actually attempted, and the CHILD lock error (not a
      // root-side failure in the hand-built tree) is what surfaced.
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
        Type: 'AWS::Foo::Bar', // unsupported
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
        return { import: vi.fn(async () => null) }; // not found
      }
      return {};
    });

    await runImport(['import', '--app', 'x', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , state] = mockSaveState.mock.calls[0] as unknown as [string, string, { resources: Record<string, unknown> }];
    expect(Object.keys(state.resources)).toEqual(['MyBucket']);

    // Summary line should reflect the 1/1/1 split.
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
        // A distinct id per stack: a child that took its parent's would pass
        // an equality on one shared value.
        mockStackInstanceIdForFirstWrite.mockImplementation(async (name: unknown) =>
          name === 'P~Child' ? CHILD_ID : ID
        );

        await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);
        expect(mockStackInstanceIdForFirstWrite).toHaveBeenCalledWith('P~Child', 'us-east-1', {
          writeAhead: false,
        });
        expect(saved('P')?.stackInstanceId).toBe(ID);
        expect(saved('P~Child')?.stackInstanceId).toBe(CHILD_ID);

        // A child that already has a record keeps its id (a re-import rebuilds
        // the child from nothing, so only this read can carry it).
        mockSaveState.mockClear();
        mockStackInstanceIdForFirstWrite.mockClear();
        // Its lifetime's retired generations and its superseded resources still
        // to delete travel with the id (#5064 / #5111).
        const retiredNameGenerations = { Gone: 3 };
        const supersededResources = [
          {
            logicalId: 'Bucket',
            supersededAt: 1,
            state: { physicalId: 'old-b', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {} },
          },
        ];
        // go-to-k/cdkd#8842: an old copy a record holds again is no longer owed.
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

        // A child with a LEGACY record stays legacy: no id is minted for it.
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

        // A child record holding a damaged id is refused, never re-minted or
        // read as legacy, and the child is not written.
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
    // `cdkd import` runs outside any stack scope, so the lookup asks for the
    // bare (sanitized) name a CloudFormation-deployed stack carries, never
    // `S-my-lb`. A lookup that did not answer is a `failed` row, not "not
    // found": before #3937 every ELBv2 resource without --resource read as
    // not found without any call.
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

    await runImport(['import', '--app', 'x', '--yes']);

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
    // A type with no SDK provider is read through Cloud Control. Recorded as
    // `sdk`, the record let `--recreate-via-cc-api` through its
    // already-on-Cloud-Control refusal, and the recreate lost the target's
    // scaling policies.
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
    // After import, the saved state must carry an observedProperties
    // baseline for every successfully-imported resource — same shape as
    // a fresh `cdkd deploy` produces — so the very first
    // `cdkd drift` run after adoption has a real AWS-current snapshot
    // and not just the user's template intent.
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
          // No readCurrentState — falls back to undefined observedProperties.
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
    // Provider without readCurrentState leaves observedProperties unset.
    expect(state.resources['MyFn']?.observedProperties).toBeUndefined();
  });

  it('does not abort the import when one resource\'s readCurrentState throws', async () => {
    // Same defensive shape as deploy: a single readCurrentState
    // failure must not fail the import. The affected resource just
    // lands without observedProperties; the next deploy populates it.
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

  // go-to-k/cdkd#8212: every route that rebuilds a record from the TEMPLATE
  // records AWS's value where AWS differs, so the next diff shows the
  // template's change; a migration records CloudFormation's deployed
  // properties (#6840) and is left as it is.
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
      // go-to-k/cdkd#8724: the key's value is AWS's read, not the template's.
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
      // go-to-k/cdkd#8654: AWS's out-of-band 30 stays (the deploy leaves it, as
      // CloudFormation does), and the baseline holds the deployed value, so
      // `cdkd drift` reports it.
      ['keeps the properties CloudFormation deployed', 50, 50, 50],
      // Unchanged code since the last deploy: the synthesized properties ARE
      // the deployed ones, so an out-of-band change stays (CloudFormation parity).
      ['keeps an unchanged row (synthesized = deployed)', 45, 45, 45],
      // A row the deployed template does not hold keeps the template's
      // properties, so it is reconciled like a plain import's.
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
    // `captureObservedForImportedResources` wrote the provider's live readback
    // onto the record VERBATIM. For a resource whose template property is a
    // `{{resolve:secretsmanager:...}}` reference the readback is the DECRYPTED
    // value, so `cdkd import` persisted the plaintext into `state.json` — the
    // GHSA-p5qg-v9gv-hc7w class the sibling `properties` walk (and, since issue
    // #1926, `cdkd state refresh-observed`) already closes.
    //
    // Every case here asserts the bag handed to `saveState` — what is actually
    // persisted — rather than an in-memory object the writer might redact later.
    const SECRET_PLAINTEXT = 'imported-observed-plaintext';
    const SECRET_EXPR = '{{resolve:secretsmanager:my-secret:SecretString:client_secret::}}';

    /** The `saveState` call for one stack name, or `undefined`. */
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
      // The readback is what AWS HOLDS: the decrypted secret at the reference's
      // position, the public sibling unchanged, one AWS-authored key the
      // template never declared, and — load-bearing — a non-secret leaf that
      // DIFFERS from the template (`ProviderName`). Every control here used to
      // hold the SAME value on both sides, which made them confluence points:
      // a writer that discarded the readback and persisted `properties`
      // wholesale satisfied all of them (measured by a reviewer). The drifted
      // leaf is what discriminates it, and it is the field's whole purpose —
      // `observedProperties` exists to record what AWS has, not what the
      // template says.
      mockGetProvider.mockImplementation(() => ({
        import: vi.fn(async () => ({ physicalId: 'idp-phys', attributes: {} })),
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc-DRIFTED-IN-AWS',
          ProviderDetails: { client_id: 'public-id', client_secret: SECRET_PLAINTEXT },
          AttributeMapping: { email: 'email' },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      // Non-vacuity: the reference must have RESOLVED. A refusal after the
      // fetch leaves `properties` on the raw expression, which is ALSO what a
      // working redaction produces there — so the fetch alone proves nothing.
      expect(smSend).toHaveBeenCalled();
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        'Failed to resolve intrinsics in Properties'
      );

      const state = savedStateFor('S');
      expect(state).toBeDefined();
      const observed = state!.resources['Idp']!.observedProperties as Record<string, unknown>;
      // The capture ran at all — without this a deleted capture call satisfies
      // every "no plaintext" assertion below vacuously.
      expect(observed, 'the observed baseline was captured').toBeDefined();

      const observedDetails = observed['ProviderDetails'] as Record<string, unknown>;
      // THE DISCRIMINATOR. `readCurrentState` returned the plaintext at this
      // position; only the redaction can turn it back into the expression.
      expect(observedDetails['client_secret']).toBe(SECRET_EXPR);
      // Over-redaction controls, one per arm the walk takes.
      expect(observedDetails['client_id'], 'a non-secret sibling is untouched').toBe('public-id');
      // go-to-k/cdkd#8661: `ProviderName` is create-only, so the import keeps
      // the template's value in `properties` (no replacement), and the
      // baseline holds that value too, so `cdkd drift` reports the difference.
      // The AWS-authored subtree below is the readback-reached control.
      expect(observed['ProviderName'], 'a kept create-only difference is in the baseline').toBe(
        'oidc'
      );
      expect(
        observed['AttributeMapping'],
        'an AWS-authored subtree the source does not carry survives'
      ).toEqual({ email: 'email' });

      // The position source itself, so the mechanism is visible rather than
      // inferred: `properties` holds the expression by the time the capture runs.
      const properties = state!.resources['Idp']!.properties['ProviderDetails'] as Record<
        string,
        unknown
      >;
      expect(properties['client_secret']).toBe(SECRET_EXPR);

      // Hard invariant over the WHOLE persisted record.
      expect(JSON.stringify(state)).not.toContain(SECRET_PLAINTEXT);
    });

    it('persists the expression for the NESTED --migrate-from-cloudformation child walk', async () => {
      // The second call site. It re-uses the same helper, so this case is not a
      // duplicate of the mechanism but of the WIRING: the child walk builds its
      // own `StackState` and saves it under `<parent>~<child>`, and a fix
      // applied at the root call site only would leave this record leaking.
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
          // `ProviderName` DRIFTED, for the reason case 1 states: without a
          // leaf whose AWS value differs from the template, a writer that
          // discarded the readback and persisted `properties` would pass.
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
        // The CHILD record carries an AWS-authored subtree, so this case pins
        // the readback reaching the child save rather than the template being
        // copied into it; the drifted deployed value is the baseline's
        // expected one (go-to-k/cdkd#8654).
        expect(observed['AttributeMapping']).toEqual({ email: 'email' });
        expect(observed['ProviderName']).toBe('oidc');
        expect(JSON.stringify(childState)).not.toContain(SECRET_PLAINTEXT);
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });

    it('closes the MIXED-leaf row too, which is what makes the rules constant load-bearing', async () => {
      // A leaf that EMBEDS the reference in surrounding text
      // (`postgres://u:{{resolve:...}}@host`) rather than being the whole
      // token. This is the dominant CDK shape and the one
      // `refuseUncertifiedReadbackPositions` exists for — the path pass
      // certifies only a WHOLE-TOKEN source leaf, so on an empty-map readback
      // a mixed leaf otherwise falls to a value scan with no needles and keeps
      // its plaintext. That refusal is selected by
      // `isReadbackProjectedFromState`, i.e. by the rules constant, so this
      // case is what a swap to any other constant reds.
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
        // What AWS holds: the ASSEMBLED string, secret and all. `ProviderName`
        // DRIFTED for the reason case 1 states — without it a writer that
        // discarded the readback would pass this case too.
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
      // The review blocker, found independently by two reviewers and measured
      // against the real redaction module before it was fixed.
      //
      // `resolveImportedProperties`' catch arm deliberately leaves the RAW
      // TEMPLATE bag in `properties` — an `Fn::Join` OBJECT for the dominant
      // CDK shape (`secret.secretValueFromJson(...)` renders as one). The
      // observed redaction is POSITION-based, so it walks a STRING readback
      // leaf against an OBJECT source leaf, takes `redactSecretsForState`'s
      // shape-divergence arm, returns the bag UNCHANGED, and the decrypted
      // value lands in `state.json`. Reachable whenever a sibling `Ref` is out
      // of scope — routine in selective mode, and in auto mode for any
      // resource no provider can import.
      //
      // The fix refuses to capture at all there. This case pins the refusal,
      // not just the absence of plaintext: `observedProperties` must be
      // UNDEFINED, which is the documented fallback (drift compares against
      // `properties` until the next successful deploy).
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
        // AWS holds the DECRYPTED value — the whole hazard.
        readCurrentState: vi.fn(async () => ({
          ProviderName: 'oidc',
          ProviderDetails: { client_secret: SECRET_PLAINTEXT },
        })),
      }));

      await runImport(['import', '--app', 'x', '--yes']);

      // PREMISE, asserted before the outcome. Measured, so the claim matches
      // what it buys: with this deleted and the resolution made to succeed the
      // case still reds, so it is not what keeps the case honest. What it does
      // is name the CAUSE in the failure message, and catch the drift where
      // the resolver stops throwing on this shape while something ELSE happens
      // to skip the capture — under which the outcome assertions would pass
      // while the arm under test had gone unreachable.
      expect(
        warnSpy.mock.calls.flat().join('\n'),
        'the resolution must actually have thrown, or this case tests nothing'
      ).toContain('Failed to resolve intrinsics in Properties');

      const state = savedStateFor('S');
      expect(state).toBeDefined();
      // The DISCLOSURE assertion first, deliberately: with the skip disabled
      // both of the next two red, and this ordering makes the failure message
      // name the leak rather than the shape.
      expect(
        JSON.stringify(state),
        'the decrypted readback must not reach the persisted record'
      ).not.toContain(SECRET_PLAINTEXT);
      expect(
        state!.resources['Idp']!.observedProperties,
        'no baseline is written when the position source is the raw template shape'
      ).toBeUndefined();
      // And the record really is on the raw shape — the premise the refusal
      // rests on, asserted rather than assumed.
      expect(
        (state!.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>)[
          'client_secret'
        ],
        'the catch arm left the raw intrinsic in place'
      ).toEqual(joinedSecret);
    });

    it('captures NO baseline when a DOWNGRADED condition drops the reference from a resolved Fn::If', async () => {
      // The second review blocker, and the one that turned an arm-by-arm patch
      // into a rule. Here resolution SUCCEEDS — nothing throws — and the
      // persisted bag still has no reference to position against.
      //
      // `cdkd import` accepts no parameter VALUES from the user, and this
      // parameter carries no `Default` either — a `Default`-carrying one WOULD
      // bind (issue #2321's retry), so an unbindable parameter is what the
      // downgrade needs. `evaluateConditions` then catches per condition and
      // records `false`. `Fn::If` then selects the branch AWS did
      // NOT take, `properties` hold the false-branch literal, and
      // `redactSecretsForState` takes its "no dynamic reference in the source
      // subtree" arm and returns the readback untouched — plaintext.
      //
      // Dominant under `--migrate-from-cloudformation`: the CloudFormation
      // stack was deployed WITH parameter values, and the re-import supplies
      // none, so every parameter-driven condition flips.
      const tmpl: CloudFormationTemplate = {
        AWSTemplateFormatVersion: '2010-09-09',
        Parameters: { Stage: { Type: 'String' } }, // no Default -> unbindable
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
        // AWS holds the value from the branch that was really deployed.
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

      // PREMISE, asserted rather than assumed, and it is the OPPOSITE of the
      // throw case's: resolution must have SUCCEEDED here, or this case would
      // be a second copy of that one rather than the arm it exists for.
      expect(
        warnSpy.mock.calls.flat().join('\n'),
        'resolution must NOT have thrown — this case is the succeeded-but-lost arm'
      ).not.toContain('Failed to resolve intrinsics in Properties');
      // ...and the persisted bag really is the branch AWS did not take, which
      // is what leaves the redaction with nothing to position against.
      expect(
        (state!.resources['Idp']!.properties['ProviderDetails'] as Record<string, unknown>)[
          'client_secret'
        ],
        'the downgraded condition selected the false branch'
      ).toBe('dev-placeholder');
    });

    it('captures NO baseline for a NESTED child whose resolution threw', async () => {
      // The nested twin of the two refusal cases above. It is not a duplicate
      // of the mechanism but of the WIRING: a reviewer measured that replacing
      // the child call site's set with an empty one left all 99 cases in this
      // file green, so the refusal shipped fenced at ONE of its two call sites
      // — the same gap the success-path child case exists to close for the
      // capture itself.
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
      // The other polarity: with no expression in the source, every leaf must
      // arrive exactly as the provider reported it.
      //
      // `structuredClone` on the way OUT of the mock is load-bearing, not
      // hygiene. Returning `readback` by reference made this case compare the
      // persisted bag against the same live object production holds, so a
      // writer that MUTATED the bag in place passed — measured by a reviewer,
      // who deleted a key and clobbered another and saw all four cases stay
      // green. The clone is what makes `toEqual` a claim about a COPY.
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

  // Issue #1897: a name built from the account / region reaches the provider as
  // the string it names, resolved for the STACK's region; a Join that also
  // names a resource is left whole, even when that resource's Ref is known.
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
          // `Other` IS in the overrides (from CloudFormation), so its Ref is
          // substituted — but the Join itself stays an intrinsic, because the
          // pre-pass runs before that substitution and saw a resource Ref.
          Comment: { 'Fn::Join': ['-', [{ Ref: 'AWS::Region' }, 'other-queue']] },
        },
      })
    );
  });

  // The dispatch reads the ONE registry `registerAllProviders` filled:
  // `runLockedImport` receives it from `importCommand` (#5835 split), and an
  // unregistered instance would answer `hasProvider` false for every type.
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

  // A template `__proto__` key must reach the provider as an OWN key: rebuilt
  // with `result[k] =`, it became the bag's prototype and `properties.Name`
  // read `shadow`. Through the command, so both rebuilding passes are on the path.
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

  /**
   * Issue [#2275](https://github.com/go-to-k/cdkd/issues/2275), the ROUTING
   * half. `tests/unit/cli/non-interactive-confirm-guards.test.ts` probes this
   * command's prompt HELPER directly (the `NON_INTERACTIVE_CONFIRM` code, the
   * refusal wording, the never-settling-question hang fence); what a
   * helper-level probe cannot see is whether the COMMAND's own call site
   * still reaches it, or has grown a second `readline.createInterface` of its
   * own. This case drives the real command path with no confirmation flag and
   * a non-TTY stdin, and asserts the refusal surfaces with nothing mutated.
   */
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
    // `formatError` renders `<name>: <message>`, so the name pins that this is
    // a `CdkdError` rather than a bare `Error` — the shape CI branches on.
    expect(message).toContain('CdkdError');
    expect(message).toContain('The cdkd import confirmation prompt cannot run');
    expect(message).toContain('-y / --yes');
    expect(readlineQuestion).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
    // The lock is acquired BEFORE this prompt, so the refusal must release it
    // on the way out -- the guarantee `docs/cli-destroy.md` states for all
    // four commands that hold a lock at their prompt. A stuck lock would block
    // every other session against this stack, not merely fail this run.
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

    await runImport(['import', '--app', 'x', '--yes']);

    // Provider failure becomes a 'failed' row, not a thrown error — so the
    // command still completes. saveState is skipped (no successful imports).
    expect(mockReleaseLock).toHaveBeenCalledTimes(1);
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('names no payload logical id or type beside a --resource remedy on the import lines (go-to-k/cdkd#3950)', async () => {
    // The provider refusals this command prints end in a `--resource` remedy,
    // and so does the not-found row. The `Failed to import` line and the plan
    // row describe a logical id or type that is not plain instead of
    // re-printing it beside that remedy, and the not-found row's fragment holes
    // it. Driven with each payload family as the logical id (the failed arm)
    // and as the logical id of a resource the provider cannot find.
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
      await runImport(['import', '--app', 'x', '--yes']);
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
    // The warning names `cdkd destroy`, `cdkd orphan`, `cdkd import` and
    // `cdkd deploy`. Pre-fix it printed the logical id inside cdkd's own
    // `'...'`, the type raw and the resolver's message (which can quote any
    // template value) on that same line. Now the id and type are described
    // when not plain, the resolver's message ends its own line, and the
    // parameter names beside the commands are described when not plain.
    // Driven with each payload family as the logical id, as the type, and as
    // the name of the unbindable parameter.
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
          // The resolver's message echoes the unresolved target
          // (`Resource <target> not found for Fn::GetAtt.`), so the payload is
          // DISPLAYED on the first line: only the line split keeps it off the
          // line that names the commands.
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
        // The echoing case's first line shows the resolver's text raw, which
        // runs when that line alone is pasted: a display residual of the
        // resolver's own messages, outside this fix (tracked in
        // go-to-k/cdkd#3479). The line that names the commands is still
        // required to run nothing.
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
    // The type half of the case above: each payload family as the `Type` of a
    // plainly named resource, through the failed arm and the not-found arm.
    // The logical ids stay plain, so only `resourceTypeShown` can describe
    // the payload on the `Failed to import` line and the plan rows.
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
      await runImport(['import', '--app', 'x', '--yes']);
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

      // Only MyBucket should have hit a provider — MyFn and MyTable are
      // skipped at the dispatcher, never reaching the provider.
      expect(bucketImport).toHaveBeenCalledTimes(1);
      expect(fnImport).not.toHaveBeenCalled();
      expect(tableImport).not.toHaveBeenCalled();

      // State carries only MyBucket.
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, unknown> },
      ];
      expect(Object.keys(state.resources)).toEqual(['MyBucket']);

      // Summary calls out the out-of-scope count.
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

      // All three providers hit. MyBucket gets explicit knownPhysicalId; the
      // others go through tag-based lookup with no override.
      expect(bucketImport).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'manual-bucket' })
      );
      // The other two have no `knownPhysicalId` key at all (the spread
      // omits it when no override exists) — they go through tag-based
      // lookup. Use `not.toHaveProperty` to assert absence.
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
      // Pre-fix this was hardcoded `{}`, so an adopted resource could not
      // back `Fn::GetAtt` the way a deployed one can.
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
      // No `attributes` key at all — the optional field is absent.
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

    // Second-order effect of persisting attributes. `resolveImportedProperties`
    // runs the real IntrinsicFunctionResolver against `stackState.resources`
    // and overwrites each imported resource's persisted `properties`, so a
    // populated `attributes` map changes what a downstream `Fn::GetAtt`
    // resolves to.
    //
    // AWS::CodeCommit::Repository is the discriminating case: its physicalId
    // is the repository NAME, and `constructAttribute` has no branch for the
    // type, so its terminal `default: return physicalId` silently produced
    // the bare name where an ARN belongs. Observed values for this exact
    // input: pre-fix `{"Queues":["my-repo"]}`, post-fix
    // `{"Queues":["arn:aws:codecommit:us-east-1:123456789012:my-repo"]}`.
    // The fix is therefore a CORRECTION of a silently-wrong persisted
    // property, and it converges import's stored shape on what `cdkd deploy`
    // would have written.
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
      // Pre-fix this was the bare physical id `'my-repo'` (constructAttribute's
      // `default: return physicalId` fallback), silently persisting a name
      // where the template asked for an ARN.
      expect(state.resources['MyPolicy']!.properties).toEqual({
        Queues: ['arn:aws:codecommit:us-east-1:123456789012:my-repo'],
        PolicyDocument: { Version: '2012-10-17', Statement: [] },
      });
      // The imported producer itself carries the attribute map that made it
      // resolvable.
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

      // Empty object -> no overrides -> auto mode dispatches all resources
      // through tag-based lookup with no knownPhysicalId.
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
      // saveState now also receives an options object — empty when no
      // existing state was found (no etag to forward, no migration pending).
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
      // The mark carries the physical id this run records, not just the id.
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
      // The lock is still released.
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
          // skipped-not-found
          return { import: vi.fn(async () => null) };
        }
        return {};
      });

      const file = join(tmpDir, 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', file, '--yes']);

      const body = readFileSync(file, 'utf-8');
      // Pretty-printed (2-space indent) + trailing newline.
      expect(body.endsWith('\n')).toBe(true);
      expect(body).toContain('  "MyBucket": "my-bucket-name"');
      const parsed = JSON.parse(body) as Record<string, string>;
      expect(parsed).toEqual({ MyBucket: 'my-bucket-name' });
      // skipped / unsupported rows must NOT appear in the file.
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

      // State NOT written (user said no), but the record file IS — that's
      // the whole point: the resolved data should not be thrown away.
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

      // Parent directory does not exist — writeFileSync raises ENOENT.
      const unwritable = join(tmpDir, 'does', 'not', 'exist', 'mapping.json');
      await runImport(['import', '--app', 'x', '--record-resource-mapping', unwritable, '--yes']);

      // The import itself completed and state was written — only the
      // record file write failed.
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const errorMessages = errorSpy.mock.calls.map((c) => String(c[0]));
      expect(errorMessages.some((m) => /Failed to write --record-resource-mapping/.test(m))).toBe(
        true
      );
    });

    it('records resolved physical IDs from --auto tag-based lookup (the typical use case)', async () => {
      // This is the user-facing scenario the flag exists for: cdkd looked
      // up the physical IDs via tags, and we want that resolved mapping
      // to disk so a non-interactive CI re-run can replay it via
      // --resource-mapping.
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
    // The user reported regression: importing a single bucket into a stack
    // whose state already contained Queue + Topic dropped the Queue + Topic
    // entries from state. Selective mode is supposed to be non-destructive
    // for unlisted resources.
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

    // go-to-k/cdkd#4523: the PRESERVED records are not this run's imports, so
    // they are never marked on the rollback journal — only the listed one is.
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

      // No --force: this is the user's bug-report scenario.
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

      // The bug we are fixing: all three logical IDs must be in state.
      expect(Object.keys(state.resources).sort()).toEqual(['MyBucket', 'MyQueue', 'MyTopic']);
      expect(state.resources['MyBucket']?.physicalId).toBe('cdkd-test-my-bucket');
      // Existing entries preserved verbatim — physical IDs still point at AWS.
      expect(state.resources['MyQueue']?.physicalId).toBe('queue-arn');
      expect(state.resources['MyTopic']?.physicalId).toBe('topic-arn');
      // Outputs inherited from existing state (the import flow never derives them).
      expect(state.outputs).toEqual({ ExistingOutput: 'preserved' });
      // Optimistic-lock etag is forwarded so a concurrent write loses cleanly.
      expect(options.expectedEtag).toBe('"existing-etag"');
    });

    it('refuses an existing record whose resources map is unreadable, qualified with this run`s bucket', async () => {
      // go-to-k/cdkd#3909: `refuseMalformedState` is handed the run's
      // `lockRecovery`, so the inspect command it ends on reads the bucket this
      // import read rather than the default profile's.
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

    /**
     * A malformed `outputs` bag on the EXISTING record (issue
     * go-to-k/cdkd#3192). `cdkd import` does not rebuild the bag the way
     * `cdkd orphan` and `cdkd scrub` do — it CARRIES it, through
     * `outputs: existingState?.outputs ?? {}` — but that `?? {}` launders a
     * `null` bag into a well-formed empty one, and a string one is carried
     * into a record the exports index then republishes. It refuses for the
     * same reason it already refuses a malformed `resources` map: this command
     * writes state, and a record saved over is gone.
     *
     * The resource map is healthy here — the two containers are independent.
     */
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
        // The MESSAGE, read off the error logger the command routes through
        // before exiting — a bare `rejects.toThrow()` is satisfied by the
        // `process.exit` mock itself and would pass for any failure at all.
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain(`'outputs'`);
        // It names THIS container: borrowing the resources refusal would tell
        // the operator their stack would be re-created, over an intact map.
        expect(message).not.toContain(`'resources'`);
        // Its inspect command reads THIS run's bucket (go-to-k/cdkd#3909).
        expect(message).toContain('--json --state-bucket test-bucket');
        // The evidence survives. This assertion is the one that matters: the
        // throw alone would also be satisfied by a refusal raised AFTER the
        // save.
        expect(
          mockSaveState,
          'cdkd import saved over a record whose outputs bag it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    /**
     * A ROW of the existing record's `resources` map that is not a resource
     * record (issue go-to-k/cdkd#3202), through the COMMAND. A selective merge
     * starts from `{ ...existingState.resources }` and saves every row it did
     * not re-import AS IT STANDS — so unguarded, `cdkd import` wrote a record
     * holding a `null` row and the next deploy or destroy met it instead. The
     * map itself is healthy here: the bag guard cannot see this.
     */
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
        // The ROW text, naming the row — not the bag one, whose "no readable
        // 'resources' map" is false over a map that is an object.
        expect(message).toContain('Broken');
        expect(message).toContain('cannot be read as resources');
        expect(message).not.toContain("no readable 'resources' map");
        // The PRE-FLIGHT refusal, not the assembled-map one: it fires before the
        // lock and before any provider import, and its text says so. Without
        // these three the pre-save twin alone satisfies every assertion above.
        expect(message).toContain('Nothing was locked');
        // Its inspect command reads THIS run's bucket (go-to-k/cdkd#3909).
        expect(message).toContain('--json --state-bucket test-bucket');
        expect(mockAcquireLock, 'the lock was taken before the refusal').not.toHaveBeenCalled();
        expect(importFn, 'a provider import ran before the refusal').not.toHaveBeenCalled();
        expect(
          mockSaveState,
          'cdkd import saved a record carrying a row it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    /**
     * THE OTHER DIRECTION, and the reason the refusal is scoped to selective
     * mode: a whole-stack `--force` import REPLACES the map from the template,
     * so it is the way OUT of such a record — refusing it would close a recovery
     * route, the rule go-to-k/cdkd#3159 set.
     */
    it('does NOT refuse the selective re-import OF the broken row — `--resource Broken=… --force` is its repair', async () => {
      // Maintainer review M1 on go-to-k/cdkd#3758: the rows named by
      // `--resource` are REPLACED by `buildStackState` from the provider's
      // answer, so refusing them would close the one per-row recovery route.
      // Only the rows the merge does NOT re-import are refused.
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
      // REPAIRED, not carried: the null row is now the imported record.
      expect(saved!.resources['MyBucket']?.physicalId).toBe('cdkd-test-my-bucket');
      // And the unlisted healthy rows are still preserved by the merge.
      expect(saved!.resources['MyQueue']?.physicalId).toBe('queue-arn');
    });

    it('refuses BEFORE saving when the listed broken row`s import did not succeed — the exemption is a promise, not a pass', async () => {
      // The pre-flight exempts a listed row because `buildStackState` will
      // replace it — and it replaces only a row whose import SUCCEEDED. A
      // provider failure on `MyBucket` leaves the stored `null` in the
      // assembled map, so the save would carry it (or the property resolution
      // would crash on it). The assembled map is re-checked instead.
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
      // Its inspect command reads THIS run's bucket (go-to-k/cdkd#3909).
      expect(errored).toContain('--json --state-bucket test-bucket');
      // The pre-flight text is NOT the one raised here: the lock is held and
      // AWS was read by then, which that text denies.
      expect(errored).not.toContain('Nothing was locked');
      // ...and the lock IS released on the way out: this is the one new
      // refusal raised while it is held (maintainer round 2, optional).
      expect(mockReleaseLock).toHaveBeenCalled();
      expect(
        mockSaveState,
        'cdkd import saved a record still carrying the row it could not re-import'
      ).not.toHaveBeenCalled();
    });

    it('refuses BEFORE the confirmation prompt on a real run without --yes', async () => {
      // Maintainer round 2, M4 (b): the re-check sits above the prompt, so the
      // user is never asked "Write state?" for a record the run then refuses.
      // Stdin is interactive here (the file's `beforeEach` sets it so), so the
      // prompt WOULD be asked through the readline mock if the ordering were
      // wrong — the assertion that it was never asked is what proves the order.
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
      // Maintainer round 2, M4: the re-check sits ABOVE the `--dry-run` return
      // and the confirmation prompt, on the map `buildStackState` assembles
      // once `rows` is final — so the preview and the real run agree, and the
      // real run never asks "Write state?" for a record it then refuses.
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
      // The dry-run verdict line must NOT have been printed: the refusal
      // comes first, which is the whole point of the placement.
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
      // The broken row is GONE from the saved record, replaced from the
      // template — which is what makes this route a recovery rather than a
      // laundering.
      expect(saved!.resources['Broken']).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('does NOT refuse a --migrate-from-cloudformation import over the same row either — the other recovery route', async () => {
      // Migration forces `selectiveMode = false` through the same expression
      // the case above relies on (import.ts computes it once). Pinned
      // separately so a later edit that splits the two arms cannot close this
      // route silently (test review of go-to-k/cdkd#3202).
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

    /**
     * The `orphans` CONTAINER on the EXISTING record (issue
     * go-to-k/cdkd#3379), through the COMMAND. The module's source fences pin
     * the guard's placement and cannot see REACHABILITY, which is what these
     * cases add.
     *
     * `cdkd import` does not launder this container the way it launders
     * `outputs` — `orphansCarriedFrom` copies the stored value verbatim — so
     * unguarded it writes a record that `cdkd deploy`, `cdkd destroy`,
     * `cdkd rollback` and a real `cdkd scrub` then refuse, and says nothing.
     */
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
        // THIS container by name: the resources map and the outputs bag are
        // both healthy here, so either sibling's text would be the wrong one.
        expect(message).toContain(`'orphans'`);
        expect(message).not.toContain(`'resources'`);
        expect(message).not.toContain(`'outputs'`);
        // Its inspect command reads THIS run's bucket (go-to-k/cdkd#3909).
        expect(message).toContain('--json --state-bucket test-bucket');
        // The assertion that discriminates placement from verdict: a guard
        // below the save would also throw, with the record already rewritten.
        expect(
          mockSaveState,
          'cdkd import saved a record whose orphans container it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    /**
     * The ROWS of a readable list (issue go-to-k/cdkd#3500), through the command.
     * `orphansCarriedFrom` copies them verbatim, so unguarded `cdkd import`
     * writes a record holding a row the next deploy cannot read.
     */
    for (const [label, row] of [
      ['null', null],
      ['a number', 5],
      ['no `state`', { logicalId: 'Gone', orphanedAt: 1 }],
      ['a non-string `logicalId`', { logicalId: 5, orphanedAt: 1, state: { physicalId: 'p', resourceType: 'AWS::SQS::Queue', properties: {} } }],
      // Added by go-to-k/cdkd#3641 item o7: the shapes every other command's table
      // carried and this one did not, so no predicate clause is fenced at one
      // command and unfenced at another.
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
          // A usable row beside it, so the guard has to refuse a list it could
          // partly read rather than a uniformly broken one.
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
        // Its commands read THIS run's bucket (go-to-k/cdkd#3909).
        expect(message).toContain('--state-bucket test-bucket');
        // The ROW text: the field here is a list, so the container refusal would
        // send the operator to rewrite a field that is already the right shape.
        expect(message).toContain('rollback-orphan record(s)');
        expect(message).not.toContain("has no readable 'orphans' list");
        expect(
          mockSaveState,
          'cdkd import saved a record holding a row it could not read'
        ).not.toHaveBeenCalled();
      });
    }

    /**
     * go-to-k/cdkd#3643: two HEALTHY rows sharing a string `logicalId`. Each
     * passes the per-row predicate, and `orphansCarriedFrom` would carry both
     * into the record this command saves — a record no cdkd writer produces,
     * which the next deploy's merge collapses to one.
     */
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
      // The one-sidedness guard for the four cases above, and the ABSENT row
      // is the load-bearing one: a stack that never had a failed deploy has no
      // `orphans` key at all, which is the ordinary record.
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
        // The ABSENT row omits the KEY rather than setting it to `undefined`:
        // an own `orphans: undefined` property is a different record, and a
        // guard keyed on `Object.hasOwn` would pass it while refusing the
        // ordinary one.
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
      // Without this the refusal above is one-sided: a guard that threw on
      // everything satisfies every case above it. The ABSENT row is
      // load-bearing — a deploy's failure-path save writes
      // `outputs: currentState.outputs`, which `JSON.stringify` DROPS when
      // undefined, so a record with no outputs is ordinary state.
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

    it('does not invent an export set for a pre-v9 existing record (#2193)', async () => {
      // `existingState()` predates the field; writing `[]` here would deny
      // every consumer of this producer's outputs on the next Fn::ImportValue.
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
      expect('exportNames' in state).toBe(false);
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
      // The outputs bag IS carried; the record that describes it is NOT. An
      // import refreshes `attributes` for the resources it imports, so a key
      // the last deploy skipped for want of one may now resolve — with no template
      // resource change for the diff's change map to un-bind on. Carried, the
      // record would hide that row until the next deploy published it.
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
      // No "overwriting N listed entry(ies)" suffix when there are no conflicts.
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
      // Listed entry overwritten; unlisted preserved.
      expect(state.resources['MyBucket']?.physicalId).toBe('new-bucket-name');
      expect(state.resources['MyQueue']?.physicalId).toBe('queue-arn');
      expect(state.resources['MyTopic']?.physicalId).toBe('topic-arn');
    });

    // Attribute carry-over on re-import. A re-imported row REPLACES the whole
    // ResourceState, so without the same-physical-id fallback in
    // buildStackState a provider whose import() returns no attributes would
    // wipe a map that a prior deploy / import had populated.
    it('re-importing at the SAME physical id preserves previously-stored attributes', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            // Populated by a prior `cdkd deploy`.
            attributes: { Arn: 'arn:aws:s3:::bucket-name' },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      // Provider returns an EXPLICIT empty map — the realistic shape. Almost
      // every shipped provider spells it `attributes: {}` rather than
      // omitting the field (s3-bucket/update-delete.ts's `importImpl`,
      // lambda-function/identity.ts, s3-bucket-policy-provider.ts, ...), so a stub
      // returning `{ physicalId }` alone would exercise a path no real
      // provider reaches. `{}` is not `undefined`, which is why
      // buildStackState normalizes empty-to-absent before the coalesce.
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

    // The two arms below pin the EMPTINESS GATE the carry-over rests on
    // (`row.attributes && Object.keys(row.attributes).length > 0`). Both
    // existing arms above hand back a fully-empty `{}`, so they are
    // structurally blind to a PARTIAL map — which is exactly the shape a
    // provider produces when its attribute read degrades (issue #1875:
    // `Route53Provider`'s hosted-zone import returns `{}` rather than a
    // partial `{ Id }` BECAUSE of this gate).
    it('a DEGRADED import reporting an EMPTY map preserves the stored attributes', async () => {
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', templateWithBucket())] });
      mockGetState.mockResolvedValueOnce({
        state: existingState({
          MyBucket: {
            physicalId: 'bucket-name',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            // A prior successful import / deploy read these.
            attributes: { Id: 'bucket-name', NameServers: ['ns-1.example.com'] },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      // The shape a best-effort attribute read degrades to when the follow-up
      // AWS call fails.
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
      // Not a bug in the gate — the gate cannot distinguish "the provider
      // read everything and this type has one attribute" from "the provider
      // kept what it could". It is the reason a degrade arm must report `{}`:
      // a partial map silently DROPS every key it omits.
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
            // These describe the OLD physical bucket.
            attributes: { Arn: 'arn:aws:s3:::old-bucket-name' },
            dependencies: [],
          },
        }),
        etag: '"e"',
      });
      mockHasProvider.mockReturnValue(true);
      mockGetProvider.mockReturnValue({
        // Explicit `{}` — the shape virtually every shipped provider returns.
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
      // Carrying `old-bucket-name`'s Arn onto the new physical id would feed
      // a stale value to Fn::GetAtt — worse than an empty map.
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
      // MyQueue / MyTopic were never re-imported (the loop `continue`s on a
      // non-`imported` outcome), so their maps come through untouched.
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
      // This is the existing destructive-overwrite path; --force is the
      // user's acknowledgement that they want the state rebuilt from the
      // template. Selective merge is a separate path (see above).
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
      // DriftedResource is NOT in the template, so auto-mode rebuild drops it.
      expect(Object.keys(state.resources).sort()).toEqual(['MyBucket', 'MyQueue', 'MyTopic']);
      expect(state.resources['DriftedResource']).toBeUndefined();
      // Outputs are still inherited (they are never derived from the import flow,
      // so the auto-mode rebuild has no reason to wipe them).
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
        // Child import cannot rely on a default matching what the parent passes.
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
      // The Ref to the Env parameter is dropped; the resource edge survives.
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
      // Migration code path consumes `tree.resources` from the recursive
      // `getCloudFormationResourceTree` walker. Top-level migration tests
      // don't exercise nesting, so `nested` stays empty.
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['MyBucket', cfnPhysical]]),
        nested: new Map(),
      });
      return { importSpy };
    }

    // Issue #2854: WIRING of the deployed-parameter comparison. The arm itself
    // is fenced in `import-deployed-parameters.test.ts`; what only the command
    // can show is WHICH stack each walk asks CloudFormation about, that the
    // answer reaches `resolveImportedProperties`, and that an import with no
    // CloudFormation stack behind it asks nothing.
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
        // The bound `NoEcho` Default persists as the mask (go-to-k/cdkd#4043).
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
        // Captured, not refused; AWS differs from the deployed value, so the
        // baseline holds the deployed one there (go-to-k/cdkd#8654).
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
        // Captured; masked where the `NoEcho` parameter fills the leaf
        // (go-to-k/cdkd#4043 Phase C), as a v11 deploy's capture is.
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
        // The nested site must NOT take the absent-stack leniency: the tree
        // says this child exists, so "does not exist" is a failure. The default
        // `cfnSend` rejects exactly that way. Also the only case that renders
        // the unavailable warning at this site, which is what makes the
        // name-not-ARN assertion bite.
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
          // The readback belongs to the BUCKET alone: the parent's nested-stack
          // row routes through the same mock, and a bucket-shaped answer there
          // would put LIVE in the parent record by the fixture's own hand.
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

          // The parameterless ROOT asks nothing; the child asks by ARN.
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
          // The readback belongs to the BUCKET alone: the parent's nested-stack
          // row routes through the same mock, and a bucket-shaped answer there
          // would put LIVE in the parent record by the fixture's own hand.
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

          // The parameterless ROOT asks nothing; the child asks by ARN.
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
          // The readback belongs to the BUCKET alone: the parent's nested-stack
          // row routes through the same mock, and a bucket-shaped answer there
          // would put LIVE in the parent record by the fixture's own hand.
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

    // Issue #1128: auto mode's per-resource fallback is an `aws:cdk:path` tag
    // walk, and that tag cannot exist on AWS (AWS rejects `aws:`-prefixed tag
    // writes; CloudFormation keeps the value in template `Metadata`). So a
    // resource whose physical name CloudFormation generated came back
    // `not found`. Auto mode now asks CloudFormation directly first.
    describe('auto-mode CloudFormation lookup (#1128)', () => {
      it('uses the CFn physical id when a stack of the same name exists', async () => {
        const { importSpy } = setupHappyPath();
        mockTryGetCfnResourceMap.mockResolvedValue({ resources: new Map([['MyBucket', 'cfn-derived-bucket']]) });

        await runImport(['import', '--app', 'x', '--yes']);

        // The provider must receive the CFn-resolved id as knownPhysicalId,
        // so its own name/tag lookup is never needed.
        expect(importSpy.mock.calls[0]![0]).toMatchObject({
          knownPhysicalId: 'cfn-derived-bucket',
          // Auto mode, no migration: the id is still CloudFormation's (#6841).
          knownPhysicalIdFromCloudFormation: true,
        });
      });

      it('does not flip into selective mode on CFn-derived ids', async () => {
        // Selective mode is keyed on user-supplied overrides. CFn-derived ids
        // are not user intent to narrow scope -- treating them as such would
        // mark every other template resource `out of scope`.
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

        // No knownPhysicalId -> the provider does its own name/tag lookup,
        // exactly as before #1128.
        expect(importSpy.mock.calls[0]![0].knownPhysicalId).toBeUndefined();
      });

      it('skips the lookup entirely in selective mode', async () => {
        // Selective mode already has every id the user cares about; a
        // speculative DescribeStackResources would be a wasted call.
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
      // Auto mode DOES consult CloudFormation for physical ids (#1128), but
      // only via the flat, non-throwing lookup. The recursive tree walk and
      // the retirement remain exclusive to --migrate-from-cloudformation:
      // adopting a stack must never silently delete the CFn stack behind it.
      setupHappyPath();
      await runImport(['import', '--app', 'x', '--yes']);
      expect(mockGetCfnResourceTree).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
      expect(mockTryGetCfnResourceMap).toHaveBeenCalledTimes(1);
    });

    it('resolves CFn physical IDs and retires using the cdkd stack name by default', async () => {
      const { importSpy } = setupHappyPath('cfn-bucket-physical');
      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      // Physical IDs resolved from CFn before the import loop.
      expect(mockGetCfnResourceTree).toHaveBeenCalledTimes(1);
      expect(mockGetCfnResourceTree.mock.calls[0]![0]).toBe('S');
      // Each provider import received the CFn-resolved physical id as
      // `knownPhysicalId` — without --resource on the CLI.
      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          logicalId: 'MyBucket',
          knownPhysicalId: 'cfn-bucket-physical',
        })
      );
      // Retirement runs with the same stack name and is given the
      // resolved cdkd state bucket so the >51,200-byte TemplateURL
      // fallback can write its transient template there.
      expect(mockPrepareRetirement).toHaveBeenCalledTimes(1);
      const arg = mockPrepareRetirement.mock.calls[0]![0] as {
        cfnStackName: string;
        yes: boolean;
        stateBucket: string;
      };
      expect(arg.cfnStackName).toBe('S');
      expect(arg.yes).toBe(true);
      // The bucket the run resolved, not merely a non-empty one: the
      // retirement runs in `runLockedImport`, which receives it from
      // `importCommand` (#5835 split).
      expect(arg.stateBucket).toBe('test-bucket');
    });

    // go-to-k/cdkd#6840: the Retain update leaves AWS at CloudFormation's
    // last-deployed configuration, so a migration records THAT, resolved like
    // any other import, and the synthesized change stays a pending diff.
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
        // The code lists a third topic the deployed template never had.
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

    // `runLockedImport` receives the region's clients from `importCommand`
    // (#5835 split): a stack living outside the CLI region must be retired
    // through the client built for ITS region, not the base one.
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

      // Both CFn calls target the explicit name.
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

      // The provider gets the user-supplied id, not the CFn-derived one.
      expect(importSpy).toHaveBeenCalledWith(
        expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'user-said' })
      );
    });

    it('does not flip into selective mode when only --migrate-from-cloudformation is set', async () => {
      // Two template resources, both resolved by CFn. Without selective-mode
      // suppression, the populated `overrides` would otherwise force
      // selective mode and skip everything as out-of-scope.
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

      // Both providers ran (auto mode), neither resource was reported
      // out-of-scope.
      expect(bucketImport).toHaveBeenCalledTimes(1);
      expect(topicImport).toHaveBeenCalledTimes(1);
      const summaryCall = infoSpy.mock.calls.find((c) =>
        String(c[0]).startsWith('Summary:')
      );
      expect(String(summaryCall?.[0])).toMatch(/0 out of scope/);
    });

    it('orders the calls correctly: CFn mapping → import → Retain update → save → DeleteStack', async () => {
      // Issue #4873: the Retain update runs BEFORE the state write, so the
      // state can be built from the ids CloudFormation holds after it.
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
      // Nothing was left unmanaged, so the closing line claims every resource.
      expect(mockDeleteRetiredStack).toHaveBeenCalledWith('S', expect.anything(), 0);
    });

    // go-to-k/cdkd#7402: a resource the code removed after the last
    // `cdk deploy` is adopted with its DEPLOYED definition, so the next
    // `cdkd deploy` deletes it, as the next `cdk deploy` would have.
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
          // Replayed through `--resource-mapping`, which refuses an id the
          // synthesized template does not declare: the removed ones stay out.
          expect(JSON.parse(readFileSync(mappingFile, 'utf-8'))).toEqual({ MyBucket: 'b-new' });
        } finally {
          rmSync(mappingDir, { recursive: true, force: true });
        }

        const resources = saved();
        expect(Object.keys(resources).sort()).toEqual(['KeptQueue', 'MyBucket', 'RemovedTopic']);
        expect(resources['RemovedTopic']).toMatchObject({
          physicalId: 'phys-RemovedTopic',
          resourceType: 'AWS::SNS::Topic',
          // Resolved against state, as any other imported record's.
          properties: { DisplayName: 'b-new-topic' },
          dependencies: ['MyBucket'],
          constructPath: 'S/RemovedTopic/Resource',
        });
        expect(resources['RemovedTopic']!['deletionPolicy']).toBeUndefined();
        // The DEPLOYED policies, never the Retain the retirement injects.
        expect(resources['KeptQueue']).toMatchObject({
          properties: { DelaySeconds: 5 },
          deletionPolicy: 'Retain',
          updateReplacePolicy: 'Retain',
        });
        // Imported by CloudFormation's id, from its deployed definition.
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
        // The policies recorded are the ones read BEFORE cdkd's Retain update.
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

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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
                // Added after the last cdk deploy: nothing in AWS is CloudFormation's for it.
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

        await runImport(['import', '--app', 'x', '--migrate-from-cloudformation']);

        const warnLines = warnSpy.mock.calls.map((c) => String(c[0]));
        const named = warnLines.filter((l) => l.includes('was removed from the code'));
        expect(named).toHaveLength(3);
        expect(named.find((l) => l.includes('ImportsValue'))).toContain(
          'ImportsValue (AWS::SNS::Topic, arn:aws:sns:us-east-1:123456789012:imports)'
        );
        expect(named.find((l) => l.includes('Unsupported'))).toContain('thing-1');
        expect(named.find((l) => l.includes('FailsImport'))).toContain('its import failed');
        // Before the prompt, so the operator can still say no.
        const lastNamedWarn = Math.max(
          ...warnSpy.mock.calls
            .map((c, i) => [String(c[0]), warnSpy.mock.invocationCallOrder[i]!] as const)
            .filter(([l]) => l.includes('was removed from the code'))
            .map(([, order]) => order)
        );
        expect(lastNamedWarn).toBeLessThan(readlineQuestion.mock.invocationCallOrder[0]!);
        expect(Object.keys(saved())).toEqual(['MyBucket']);
        // No template row was lost, so the template-row warning stays quiet.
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
        // The next diff shows the subscription's change, and its record
        // depends on the topic, so the deploy deletes the topic after it.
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

        await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

        const resources = saved();
        // Never a record naming an id state does not hold.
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

    // ---- Issue #4873: the Retain update can REPLACE a resource ----
    describe('a Retain update that replaces a resource (issue #4873)', () => {
      const tree = (bucketId: string): CfnStackResourceTree => ({
        stackName: 'S',
        physicalId: 'S',
        resources: new Map([['MyBucket', bucketId]]),
        nested: new Map(),
      });
      // The provider adopts whatever id it is handed, as a real one does.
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

      // Parent P with one nested child whose Doc the Retain update replaces.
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

        // The superseded id is what the pre-fix code recorded; destroy then
        // deleted it and left the live replacement behind.
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        expect(savedRoot().resources['MyBucket']!.physicalId).toBe('S-MyBucket-NEW');
        expect(importSpy).toHaveBeenLastCalledWith(
          expect.objectContaining({ logicalId: 'MyBucket', knownPhysicalId: 'S-MyBucket-NEW' })
        );
        // The re-read comes after the update and before the save.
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

      // The root row of a nested stack is never adopted as replaced: its id is
      // cdkd's synthesized ARN. The filter reads the template `runLockedImport`
      // receives from `importCommand` (#5835 split).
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

        // The update completed, so a replacement may have happened that a
        // re-run (which runs no update) will never report: the error says how
        // to find the retained copies.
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
        // The new copy is not yet readable: adopting the rest and deleting the
        // stack would orphan it with no warning.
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
        // The partial case the refusal exists for: writing the survivor and
        // deleting the stack would orphan the lost row with no warning.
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
        // C reads as not-found while it still points at the superseded A.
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
        // The first orphan warning (1 of 2) is not repeated once none remain.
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

          // The first dispatch wrote S-MyBucket-OLD; a --resource-mapping
          // re-run would have pinned it.
          expect(JSON.parse(readFileSync(mapFile, 'utf-8'))).toEqual({ MyTopic: 'topic-arn' });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('a changed id on a row the template does not hold triggers no re-dispatch and no warning', async () => {
        // DescribeStackResources can list a row the synthesized template has
        // no importable entry for; cdkd adopts nothing for it, so a changed id
        // there is not a replacement this import acts on.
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
          // The child's record is saved before the stack is deleted.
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
          // The parent's record is already saved (children are written after
          // it); the child's is not, and the stack is never deleted.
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
          // Doc (replaced, imports by its new id) names Failer, whose import fails.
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

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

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
          // The child's code no longer declares Doc; only its deployed template does.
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
      // Empty template ⇒ zero imports ⇒ no state write ⇒ no retirement.
      mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template({}))] });
      mockHasProvider.mockReturnValue(false);

      await runImport(['import', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

      // CFn mapping still resolved (we paid the round-trip), but neither
      // saveState nor retire ran.
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
    });

    it('warns when a partial import leaves resources unmanaged after retirement', async () => {
      // Two-resource template, only one provider; the unimported resource
      // becomes an AWS orphan once the CFn stack is retired.
      const tmpl = template({
        MyBucket: {
          Type: 'AWS::S3::Bucket',
          Properties: {},
          Metadata: { 'aws:cdk:path': 'S/MyBucket' },
        },
        Untouched: {
          Type: 'AWS::Foo::Bar', // no provider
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
      // Retirement still runs (warning is informational, not a refusal).
      expect(mockPrepareRetirement).toHaveBeenCalledTimes(1);
    });

    it('rejects --dry-run combined with --migrate-from-cloudformation', async () => {
      setupHappyPath();

      await expect(
        runImport(['import', '--app', 'x', '--migrate-from-cloudformation', '--dry-run'])
      ).rejects.toThrow();
      expect(errorSpy.mock.calls[0]?.[0]).toMatch(/not compatible with --dry-run/);
      // Reject at parse time — never hit AWS.
      expect(mockGetCfnResourceTree).not.toHaveBeenCalled();
      expect(mockPrepareRetirement).not.toHaveBeenCalled();
    });

    // ---- Issue #464: recursive nested-stack support ----
    describe('nested-stack recursive walk (issue #464)', () => {
      it('short-circuits AWS::CloudFormation::Stack rows to cdkd-local synth ARN (no provider.import)', async () => {
        // Parent template carries one nested-stack row + one leaf bucket.
        // The dispatch loop must NOT call provider.import for the nested
        // row (NestedStackProvider has no import()) and must record the
        // synthesized cdkd-local ARN in state — matching what
        // NestedStackProvider.create would write at deploy time.
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          const childTemplateBody = { Resources: { ChildBucket: { Type: 'AWS::S3::Bucket', Properties: {} } } };
          // Write the child template so the per-child walk can read it.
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
              // Both the root Bucket and the ChildBucket land here — the
              // per-child walk uses the same provider registry.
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

          // Root state save: 2 entries (Bucket + Child). Child's
          // physicalId is the synth cdkd-local ARN (NOT the AWS child ARN).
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

          // The child lock is taken under the ROOT's owner string, which
          // `runLockedImport` receives from `importCommand` (#5835 split).
          const lockCalls = mockAcquireLock.mock.calls as unknown as unknown[][];
          const rootLock = lockCalls.find((c) => c[0] === 'P');
          const childLock = lockCalls.find((c) => c[0] === 'P~Child');
          expect(rootLock?.[2]).toEqual(expect.stringMatching(/@.+:\d+$/));
          expect(childLock?.[2]).toBe(rootLock?.[2]);

          // Child state save: keyed by `P~Child`, carries parent-link fields.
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
          // Per-child lock acquired + released.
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
        // Memory rule `feedback_destructive_state_test_coverage.md`:
        // failure paths of state-mutating code must verify the cleanup
        // contract holds. Here: `importNestedStackChildrenRecursive`
        // acquires the child's lock before its per-resource dispatch
        // loop and releases it in `finally` — if `importOne` (via
        // `provider.import`) throws mid-walk, the lock MUST still be
        // released before the error propagates up.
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
          // Make the child's import throw — `importOne` catches at the
          // provider level and returns a `failed` row (not a thrown
          // exception), so we need to fail in a way that bubbles UP
          // past the dispatch loop. Easiest: throw from `provider.import`
          // BUT the `importOne` catch wraps it as `failed`, never
          // throws. So instead force a state-save failure (downstream
          // of the dispatch loop, inside the lock-protected scope) by
          // making mockSaveState throw on the child stack name.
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
          // saveState throws ONLY for the child stack (parent's save
          // succeeds first); the child's `finally` should still release
          // the child's lock before the error propagates to runImport's
          // outer finally.
          mockSaveState.mockImplementation((stackName: unknown) => {
            if (stackName === 'P~Child') {
              return Promise.reject(new Error('synthetic child saveState failure'));
            }
            return Promise.resolve('etag');
          });

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();

          // Per-child lock was acquired then released, even though
          // child saveState threw — this is the load-bearing assertion.
          const childAcquires = mockAcquireLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          const childReleases = mockReleaseLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P~Child'
          );
          expect(childAcquires).toHaveLength(1);
          expect(childReleases).toHaveLength(1);
          // Root lock also released (runImport's outer finally).
          const rootReleases = mockReleaseLock.mock.calls.filter(
            (c) => (c as unknown[])[0] === 'P'
          );
          expect(rootReleases).toHaveLength(1);
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it("applies the Default-only retry to the NESTED CHILD's own parameters too (issue #2321)", async () => {
        // COVERAGE for the SECOND call site of `resolveImportedProperties`
        // (the recursive child walk). Every other #2321 case drives only the
        // ROOT site, so a fix applied at one and not the other would pass
        // them all -- the helper is shared today, and this case is what keeps
        // the two from diverging.
        //
        // The CHILD template carries the mixed parameter shape: `VpcId`
        // required (so the child's own `resolveParameters` throws) plus
        // `Stage` defaulted. A nested child is exactly where this bites in
        // practice, since CDK threads parent values down as child Parameters.
        //
        // THE DISCRIMINATOR is the value in the CHILD's state record:
        // `child-dev-bucket` versus the verbatim `child-${Stage}-bucket`.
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
        // The recursive nested-stack flow needs the caller's AWS account ID
        // to synthesize the cdkd-local ARN it writes into the parent's
        // state for the nested-stack row (mirrors what
        // `NestedStackProvider.create` does at deploy time — issue #464).
        // When STS returns no `Account`, the flow must abort up front with
        // an actionable message instead of silently writing a malformed
        // ARN downstream.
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
          // Override the STS GetCallerIdentity response for this single
          // call — return an empty object (no `Account` field).
          stsSend.mockResolvedValueOnce({} as never);

          await expect(
            runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation'])
          ).rejects.toThrow();
          const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
          expect(lastError).toMatch(/STS GetCallerIdentity returned no Account/);
          // go-to-k/cdkd#3959: the credential check names the run's --profile.
          expect(lastError).toContain(check);
          // Bail-out happens before any state write or retire round-trip.
          expect(mockSaveState).not.toHaveBeenCalled();
          expect(mockPrepareRetirement).not.toHaveBeenCalled();
        } finally {
          setPasteableAwsProfile(undefined);
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('writes child state recursively for depth-2 (grandchild) nested stacks', async () => {
        // Verifies `importNestedStackChildrenRecursive` recurses past the
        // first level — for a Parent → Child → Grandchild tree, three
        // `saveState` calls must land: one for the root, one for the
        // child (keyed `P~Child`), one for the grandchild (keyed
        // `P~Child~Grandchild`). Each child carries the v6 parent-link
        // fields pointing one level up.
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-d2-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          const grandchildTemplatePath = join(tmpdirPath, 'Grandchild.nested.template.json');
          // Grandchild leaf template.
          writeFileSync(
            grandchildTemplatePath,
            JSON.stringify({
              Resources: {
                GrandchildBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
              },
            })
          );
          // Child template carries one leaf bucket + the grandchild
          // nested-stack row. Metadata['aws:asset:path'] is what
          // `indexGrandchildTemplatePaths` reads to find the grandchild
          // file on disk — use the leaf filename so `path.join(dir, ...)`
          // resolves to the actual file.
          writeFileSync(
            childTemplatePath,
            JSON.stringify({
              Resources: {
                ChildBucket: { Type: 'AWS::S3::Bucket', Properties: {} },
                // go-to-k/cdkd#4523: a row this walk does NOT import (no
                // provider), which must not be marked on the child's journal.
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

          await runImport(['import', 'P', '--app', 'x', '--yes', '--migrate-from-cloudformation']);

          // Three saveState calls — root, child, grandchild.
          const saveCalls = mockSaveState.mock.calls.map((c) => (c as unknown[])[0]);
          expect(saveCalls).toContain('P');
          expect(saveCalls).toContain('P~Child');
          expect(saveCalls).toContain('P~Child~Grandchild');
          // go-to-k/cdkd#4523: each child's own journal is marked with what
          // that child imported, before its state write.
          const markFor = (stack: string) =>
            mockMarkRollbackJournalImported.mock.calls.find((c) => c[0] === stack);
          // Exactly the rows this walk imported, each with the physical id it
          // records: `ChildNoImpl` is absent.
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
          // Marked before the child's own state write.
          const childMark = mockMarkRollbackJournalImported.mock.calls.findIndex((c) => c[0] === 'P~Child');
          const childSave = mockSaveState.mock.calls.findIndex((c) => (c as unknown[])[0] === 'P~Child');
          expect(mockMarkRollbackJournalImported.mock.invocationCallOrder[childMark]!).toBeLessThan(
            mockSaveState.mock.invocationCallOrder[childSave]!
          );

          // Region is propagated parent → child → grandchild.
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
          // Parent-link fields point one level up (NOT to the root).
          expect(grandSave[2].parentStack).toBe('P~Child');
          expect(grandSave[2].parentLogicalId).toBe('Grandchild');
          expect(grandSave[2].parentRegion).toBe('us-east-1');
          expect(Object.keys(grandSave[2].resources)).toContain('GrandchildBucket');
        } finally {
          rmSync(tmpdirPath, { recursive: true, force: true });
        }
      });

      it('follows the RAW grandchild aws:asset:path in asset-redirect mode (go-to-k/cdkd#3450)', async () => {
        // The rewrite walks every string in the child template, the
        // grandchild row's `aws:asset:path` included. Indexed from the
        // REWRITTEN template, the walk read `<TARGET>/x.json` while the deploy
        // (index first) follows `<SRC>/x.json`. The two files hold different
        // resources, so the grandchild's saved record says which one was read.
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
        // `indexGrandchildTemplatePaths` refuses absolute paths on
        // grandchild nested-stack rows — `path.join(dir, '/abs/foo')`
        // would silently bypass the cloud assembly's directory and
        // point outside cdk.out, so the recursive walker fails up front
        // with a clear error.
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-abs-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          // Child carries a grandchild nested-stack row with an absolute
          // `aws:asset:path`.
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
        // The containment half (issue go-to-k/cdkd#3489): `path.join`
        // FOLDS `..`, so this row resolved out of cdk.out and its contents
        // were read and imported into cdkd state. The absolute tripwire
        // above cannot see the shape, so both refusals exist and must stay
        // worded apart.
        const tmpdirPath = mkdtempSync(join(tmpdir(), 'cdkd-import-nested-escape-'));
        try {
          const childTemplatePath = join(tmpdirPath, 'Child.nested.template.json');
          // Child carries a grandchild nested-stack row whose
          // `aws:asset:path` leaves the child template's directory.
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
          // Distinguishable from the tripwire beside it.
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
        // AWS reports a DIFFERENT nested child than the synth template.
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
        // The error names BOTH directions of the mismatch.
        const lastError = String(errorSpy.mock.calls.at(-1)?.[0]);
        expect(lastError).toMatch(/AOnly/);
        expect(lastError).toMatch(/BOnly/);
        expect(mockPrepareRetirement).not.toHaveBeenCalled();
      });
    });
  });

  // go-to-k/cdkd#7592: the #7580 / #7590 pre-flight over every nested child of
  // a migration, before the ROOT's state write, so a refused child leaves
  // nothing written (`nested-preflight.ts`).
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
    // Every error line: a failed row's import logs one before a refusal.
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
      // Undecided before the dispatch, so the root's resources WERE read.
      expect(providerImport).toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();

      // Control: the condition selecting AWS::NoValue imports root and child.
      withCondition('eu-west-1');
      mockReadDeployedTemplate.mockClear();
      await migrate();
      expect(savedStacks()).toEqual(['P', 'P~Child']);
      // The walk records from the template the plan read: one read per stack.
      expect(mockReadDeployedTemplate.mock.calls.map((c) => c[1])).toEqual(['P', childArn]);
    });

    it('leaves to the deploy an Fn::If key whose condition reads a child parameter', async () => {
      // The import binds Stage to its Default; the deploy to what the parent passes.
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
      // The import evaluates AWS::StackName without the stack's name.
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
      // Root feeds the child's S from a secret; the child feeds the
      // grandchild's G from S, so G is secret too (#7449): the synthesized bag
      // reads it where the deployed one holds a literal, so the synthesized
      // bag, holding the key, is recorded. Refused before anything is written.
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
      // CloudFormation's Param reads Removed, a resource the code removed;
      // Removed's import fails, so Param records its synthesized properties
      // (#7402), which carry the key: the one refusal after the root's write.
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

  // Closes issue #328: pre-fix, `buildStackState` wrote the synth
  // template's Properties literal into `state.properties` verbatim —
  // intrinsics (Ref / Fn::GetAtt / Fn::Sub) and all — which broke
  // `cdkd destroy` for sub-resource types whose `delete()` reads
  // properties at delete time (e.g. AWS::Lambda::Permission whose
  // `FunctionName` is `{Fn::GetAtt: [..., 'Arn']}`). After import,
  // every resource's `state.properties` must hold resolved values, the
  // same shape `cdkd deploy` writes.
  describe('intrinsic resolution in state.properties (issue #328)', () => {
    it('resolves Fn::GetAtt: [..., "Arn"] in Lambda Permission FunctionName to the function ARN', async () => {
      // Canonical bug repro: AWS::Lambda::Permission.FunctionName carries
      // `{Fn::GetAtt: [MyFn, 'Arn']}` in the synth template. After
      // import, state.properties.FunctionName must be the resolved ARN
      // string, NOT the intrinsic object — otherwise `cdkd destroy`
      // passes the raw `{Fn::GetAtt: ...}` to RemovePermission's
      // FunctionName field and AWS rejects with `1 validation error
      // detected: ... failed to satisfy constraint`.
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
      // The Lambda function arn is constructed deterministically by
      // `constructAttribute` from the resolved Lambda physicalId.
      // Without an STS mock, the resolver's getAccountInfo falls back
      // to '123456789012' / 'us-east-1' / 'aws'.
      expect(state.resources['MyPerm']?.properties['FunctionName']).toBe(
        'arn:aws:lambda:us-east-1:123456789012:function:my-fn-1234ABCD'
      );
      // Untouched literal properties survive the resolver pass.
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
      // IAM Policy on a Role: `Roles: [{Ref: MyRole}]` → resolves to
      // `Roles: [<physicalId>]` after import. Same shape that `cdkd
      // deploy` writes.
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
      // The end-to-end shape of issue #2285. `resolveParameters` throws on
      // `Stage` (declared, no `Default`), and `resolveImportedProperties`
      // catches it and resolves anyway on a context that is NOT `bestEffort`,
      // so the `Fn::Sub` reaches the resolver unbindable. This template
      // declares NOTHING but that one parameter, so issue #2321's
      // `Default`-only retry has nothing to bind and the bag stays EMPTY --
      // which is what keeps this arm a test of the refusal rather than of the
      // bag.
      //
      // THE DISCRIMINATOR is what lands in state. Before the fix the resolver
      // kept the placeholder and `topic-${Stage}` was persisted as a literal
      // STRING -- which then becomes the desired bag of the next `cdkd deploy`
      // and the bag `cdkd destroy` hands a provider. It must now be the raw
      // intrinsic OBJECT instead.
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
      // The parameter is NAMED, so the operator knows which one to give a
      // `Default`; `cdkd import` has no flag that could bind it.
      expect(warned).toContain(
        "declares parameter(s) with no 'Default' that an import cannot bind (Stage)"
      );
      // The pre-existing sibling-shaped guidance is NOT replaced -- both
      // causes reach this catch.
      // Per-resource: 'cdkd state orphan' would drop the whole stack's record (go-to-k/cdkd#3996).
      expect(warned).toContain(
        "remove this resource from state with cdkd orphan '<StackPath/Path/To/Resource>'"
      );
    });

    it("binds a sibling parameter's own Default when another parameter is unbindable, so its Fn::Sub is RESOLVED not persisted verbatim (issue #2321)", async () => {
      // Issue #2321. `resolveParameters` is all-or-nothing: it throws on
      // `VpcId` (declared, no `Default`), and `resolveImportedProperties` used
      // to continue with an EMPTY bag -- discarding `Stage`'s `Default` along
      // with it. Issue #2285's refusal cannot close that hole, because `Stage`
      // HAS a `Default` and is therefore correctly OUT of the unbound
      // population, so the placeholder was kept and laundered.
      //
      // THE DISCRIMINATOR is the recorded value of a property built from the
      // DEFAULTED parameter. Pre-fix it is the literal STRING
      // `app-${Stage}-topic` (the placeholder verbatim, which then becomes the
      // desired bag of the next `cdkd deploy` and the bag `cdkd destroy` hands
      // a provider); post-fix it is `app-dev-topic`, the template's own
      // declared default. A test asserting only that the import SUCCEEDS would
      // pass in both worlds.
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
      // Nothing failed for this resource, so no per-resource warning at all --
      // the pre-fix world reached the SAME `saveState` with a laundered value
      // and no warning either, which is why the assertion above is on the
      // recorded VALUE and not on the absence of a warn.
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        'Failed to resolve intrinsics in Properties for imported resource MyTopic ('
      );
    });

    it('still refuses the UNBINDABLE parameter and names only it, while its Default-carrying sibling resolves (issues #2285 + #2321)', async () => {
      // The two behaviours have to hold in the SAME template, because the
      // #2321 remedy is a partially-bound bag and the obvious wrong version of
      // it -- binding every declared parameter to something -- would move
      // `VpcId` out of `isUnboundTemplateParameter`'s population and silently
      // undo #2285.
      //
      // DISCRIMINATORS, one per resource:
      //   - MyTopic: `app-dev-topic` vs the pre-#2321 literal `app-${Stage}-topic`.
      //   - MyQueue: the raw `Fn::Sub` OBJECT plus a warn clause naming
      //     `(VpcId)` and NOT `Stage` -- a bag that over-bound would drop the
      //     clause entirely and record a bound-to-junk `app-<x>-queue` string.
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
      // The defaulted parameter binds.
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-dev-topic');
      // NEGATIVE CONTROL: the unbindable one is still REFUSED, so the raw
      // intrinsic object is what reaches state -- issue #2285 is not weakened.
      expect(state.resources['MyQueue']?.properties['QueueName']).toEqual({
        'Fn::Sub': 'app-${VpcId}-queue',
      });

      const warned = warnSpy.mock.calls.flat().join('\n');
      expect(warned).toContain(
        'Failed to resolve intrinsics in Properties for imported resource MyQueue (AWS::SQS::Queue)'
      );
      // The warn arm still enumerates EXACTLY the genuinely unbound
      // parameters. Asserted on the parsed clause rather than by substring, so
      // a list that grew to `VpcId, Stage` cannot pass on the `VpcId` match.
      const clause = /declares parameter\(s\) with no 'Default' that an import cannot bind \(([^)]*)\)/.exec(
        warned
      );
      expect(clause?.[1]).toBe('VpcId');
    });

    it("binds a FALSY Default -- the `'Default' in definition` presence test, not truthiness (issue #2321)", async () => {
      // FENCE for the spelling `defaultOnlyParameterTemplate` uses. The filter
      // asks `'Default' in definition`; the two natural rewrites are
      // `Boolean(d.Default)` and `d.Default !== undefined`, and BOTH pass every
      // other case in this file, so without this pair the spelling is free to
      // drift into a bug.
      //
      // `Default: ''` is the standard CFn idiom for an optional String (as are
      // `Default: 0` and `Default: false`), and `resolveParameters` binds it
      // faithfully. Under `Boolean(d.Default)` the parameter is filtered OUT of
      // the retry template, so it is unbound at the resolver, carries a
      // `Default` (hence is NOT in issue #2285's refusable population), and its
      // placeholder is kept -- issue #2321's exact defect, re-opened.
      //
      // THE DISCRIMINATOR is `app--topic` (the empty default actually
      // substituted) versus the verbatim `app-${Suffix}-topic`.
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
      // The other half of the fence above, aimed at `d.Default !== undefined`.
      // A key PRESENT with an `undefined` value is a BINDING for both
      // `resolveParameters` (it falls through to the `Default` branch and
      // assigns `undefined`) and `isUnboundTemplateParameter` (`'Default' in
      // definition` short-circuits), which is exactly what the helper's JSDoc
      // claims -- so the claim needs a case.
      //
      // THE DISCRIMINATOR is `app-undefined-topic`. That string is
      // `resolveRef`'s own long-standing contract for a key bound to
      // `undefined` (documented as deliberately unchanged by issue #2285), and
      // it is reachable ONLY when the retry template kept the parameter. Under
      // `d.Default !== undefined` the parameter is dropped from the retry, so
      // nothing binds it and the placeholder survives as the verbatim
      // `app-${Ghost}-topic` instead.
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
      // FENCE for the `{ ...template, Parameters: defaulted }` SPREAD, and for
      // the design claim that re-entering `resolveParameters` (rather than
      // hand-binding each `Default`) keeps the SSM arm identical to the happy
      // path. Both were unexercised: dropping the spread to
      // `{ Parameters: defaulted }` passed every other case in this file.
      //
      // The spread is load-bearing because `resolveParameters` decides whether
      // an `AWS::SSM::Parameter::Value<...>` default is worth a `GetParameter`
      // by walking the template's RESOURCES for references to it. Without the
      // spread the retry template has no `Resources`, so the parameter looks
      // unreferenced, the lookup is SKIPPED, and it never enters the bag.
      //
      // THE DISCRIMINATOR is two-part: the recorded `app-ami-0abc-topic` (the
      // SSM VALUE substituted, not the path), and `ssmSend` having actually
      // been called. A hand-binding implementation would have recorded the raw
      // path `app-/my/image/id-topic`, and the no-spread mutation records the
      // verbatim `app-${ImageId}-topic`.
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
      // Direct evidence the SSM arm ran, rather than inferring it from the
      // value: a hand-binding implementation would record the PATH and this
      // assertion is what separates the two.
      expect(ssmSend).toHaveBeenCalled();
    });

    it('falls back to an empty bag when the Default-only retry ITSELF throws, and still writes state (issue #2321)', async () => {
      // FENCE for the inner catch. Replacing `parameters = {}` with
      // `throw defaultsErr` passed every other case in this file, so the
      // promise that a failed retry does not abort an import that already
      // succeeded against AWS was unverified -- and the work it would lose is
      // real AWS-side adoption that cannot be undone.
      //
      // The reachable trigger is an SSM-typed default whose `GetParameter` is
      // rejected. The rejection is shaped like the real one (a named
      // `ParameterNotFound`), not a bare `Error`, because the arm is reached
      // by whatever `resolveParameters` propagates.
      //
      // THE DISCRIMINATOR is that `saveState` is still called once. Under the
      // `throw` mutation the import aborts and state is never written.
      //
      // This case ALSO pins the KNOWN RESIDUAL that `import.ts` records at
      // that fallback and that `isUnboundTemplateParameter`'s JSDoc cites as
      // its live producer: on this arm the bag is empty, so `import.ts` omits
      // the `parameters` key, the context carries `parameters: undefined`, and
      // a `Default`-carrying parameter is NOT in issue #2285's refusable
      // population -- so `${Stage}` is written verbatim, exactly the #2321
      // defect, surviving on this one path. It is asserted rather than merely
      // described so the residual cannot widen unnoticed and the resolver's
      // claim about this arm cannot go stale.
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

      // The import is NOT aborted: the resource is already adopted on the AWS
      // side, so the state write must still happen.
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      // The pinned residual, and the live counter-example the resolver's
      // exclusion rests on.
      expect(state.resources['MyTopic']?.properties['TopicName']).toBe('app-${Stage}-topic');
    });

    it('warns and leaves raw intrinsic in place when reference cannot be resolved', async () => {
      // Permission references a Lambda that wasn't in the importable
      // set (e.g. a sibling resource type without an `import()` impl,
      // or out-of-scope in selective mode). The resolver throws; the
      // import flow must NOT abort — log + leave the intrinsic shape
      // intact so the eventual destroy failure is narrowed to this
      // one resource rather than blowing up the whole adoption flow.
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

      // State write still happens (import succeeded against AWS) but
      // the unresolvable property carries a warn.
      expect(mockSaveState).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/Failed to resolve intrinsics in Properties for imported resource MyPerm \(AWS::Lambda::Permission\)/)
      );
      // NEGATIVE CONTROL for the parameter-shaped arm added with issue #2285:
      // this template declares NO parameters, so the failure is purely
      // sibling-shaped and the parameter clause must not appear. Without this
      // assertion a clause appended unconditionally would pass every case.
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain(
        "declares parameter(s) with no 'Default'"
      );
      const [, , state] = mockSaveState.mock.calls[0] as unknown as [
        string,
        string,
        { resources: Record<string, { properties: Record<string, unknown> }> },
      ];
      // Raw intrinsic preserved — the resource is on AWS, the user can
      // re-import after adopting NotImportedFn, or `cdkd state orphan`
      // to scrub it.
      expect(state.resources['MyPerm']?.properties['FunctionName']).toEqual({
        'Fn::GetAtt': ['NotImportedFn', 'Arn'],
      });
    });
  });

  // go-to-k/cdkd#6887: each taggable resource records the stack tags merged
  // in, as `cdkd deploy` desires them (#6871), so the next deploy shows no
  // `Tags` update for tags the resource already holds.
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
        // A prior record of the middle stack carries a stale field, which the
        // migration must replace (it is restored by the record carry).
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
        // Nothing changed since the migration, so the next deploy re-runs no row.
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
        // The row's Tags as CloudFormation last deployed them: a literal pair,
        // a `Ref` CloudFormation resolved (a NoEcho parameter, say) and a
        // dynamic reference. The child CloudFormation stack holds all three
        // RESOLVED, so its own tags are never read.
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
        // The parent's tags plus the row's literal pair; a key the row sets to
        // a resolved value is not recorded, the parent's value for it neither.
        expect(savedTags('P~Child')).toEqual([
          { Key: 'own', Value: 'mine' },
          { Key: 'team', Value: 'parent' },
          { Key: 'row', Value: 'child' },
        ]);
        // go-to-k/cdkd#6900: the parent records what the child was migrated
        // with, so the next deploy does not re-run it for its tags.
        expect(savedNestedStackTags('P')).toEqual({ Child: { team: 'parent', row: 'child' } });
        expect(savedNestedStackTags('P~Child')).toBeUndefined();
      } finally {
        rmSync(tmpdirPath, { recursive: true, force: true });
      }
    });
  });
});

describe('cdkd import --help text (issue #1664)', () => {
  // The `aws:cdk:path` tag walk was removed in issue #1134 (AWS reserves the
  // `aws:` tag prefix, so the tag can never exist on a real resource and the
  // walk could not match), but the CLI help kept describing it — and the help
  // is the copy a user reads first. These assert the FEARED shape is gone
  // rather than only that today's wording is present: any re-introduction of
  // the tag-walk vocabulary fails, whatever the surrounding sentence says.
  const help = () => createImportCommand().helpInformation();

  it('never describes a tag walk / tag-import anywhere in the help', () => {
    expect(help()).not.toMatch(/aws:cdk:path|tag-import|tag-based|tag-resolved|by tag\b/i);
  });

  it("states auto mode's real resolution order (physical name, then DescribeStackResources)", () => {
    const text = help();
    expect(text).toMatch(/physical-name property/);
    expect(text).toMatch(/DescribeStackResources/);
    // The order matters: the property is consulted first, the CFn stack second.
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
  // A CDK Stage that failed to load fails synthesis, so import never selects
  // among the stacks that did load. A selection that matches nothing goes
  // through the shared `renderNoStackMatch`, which is called REAL here: this
  // is a wiring test.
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

  // Refused at SELECTION: no lock taken and nothing saved.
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

  // go-to-k/cdkd#5807: a failed context lookup blocks only the stack imported into.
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
      // The refusal precedes the region probe on state and the target line.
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
