import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));

// go-to-k/cdkd#6769: every SDK-readable type left the deny-list, and its one
// real entry (a nested stack) is decided before the deny-list is consulted, so
// the deny-list arms run on a test-only entry.
vi.mock('../../../src/analyzer/drift-cc-api-deny-list.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/analyzer/drift-cc-api-deny-list.js')>();
  return {
    ...actual,
    CC_API_FALLBACK_DENY_LIST: {
      ...actual.CC_API_FALLBACK_DENY_LIST,
      'AWS::Test::DenyListed': 'a test-only entry',
    },
  };
});
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { registerVerboseRunProbe } from '../../../src/utils/aws-failure-text.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const errorSpy = vi.hoisted(() => vi.fn());
// Hoisted so the issue-#1515 denial tests can read what the command WARNED.
const warnSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => ({
  // Issue #2230: `drift.ts` calls this on the `--json` path to claim stdout for
  // the payload. Absent from the mock it is `undefined`, the call throws before
  // `writeJsonReport`, and every `--json` case in the file parses an EMPTY
  // string -- which is how a missing mock export reads as a broken payload.
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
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

const confirmOverride = vi.hoisted(() => ({ answer: undefined as boolean | undefined }));
vi.mock('../../../src/cli/commands/confirm-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/commands/confirm-prompt.js')>();
  return {
    ...actual,
    confirmOrRefuse: (...args: Parameters<typeof actual.confirmOrRefuse>) =>
      confirmOverride.answer === undefined
        ? actual.confirmOrRefuse(...args)
        : Promise.resolve(confirmOverride.answer),
  };
});

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

// Issue #1515: the principal canonicalization resolves an IAM role/user ARN to
// its unique id via `iam:GetRole` / `GetUser`. The client is only touched when
// a policy actually carries a unique-id principal, so every other test in this
// file never reaches it.
const mockIamSend = vi.hoisted(() => vi.fn());
// The region of the per-stack AWS scope the code is running in, or
// `undefined` outside one (go-to-k/cdkd#4283: detection reads run in the
// STACK's region, never the command's).
const awsScope = vi.hoisted(() => ({
  region: undefined as string | undefined,
  providerRegion: undefined as string | undefined,
  ccRegion: undefined as string | undefined,
}));
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn((config?: { region?: string }) => ({
    configuredRegion: config?.region,
    get s3() {
      return {};
    },
    get iam() {
      return { send: mockIamSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (clients: { configuredRegion?: string }, fn: () => unknown) => {
    const previous = awsScope.region;
    awsScope.region = clients.configuredRegion;
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(() => {
        awsScope.region = previous;
      });
    }
    awsScope.region = previous;
    return result;
  },
  getAwsClients: vi.fn(),
}));

const mockGetState =
  vi.fn<
    (
      stackName: string,
      region: string
    ) => Promise<{ state: StackState; etag: string; migrationPending?: boolean } | null>
  >();
const mockListStacks =
  vi.fn<() => Promise<Array<{ stackName: string; region?: string }>>>();
const mockVerifyBucketExists = vi.fn<() => Promise<void>>();
const mockSaveState =
  vi.fn<
    (
      stackName: string,
      region: string,
      state: StackState,
      options?: { expectedEtag?: string; migrateLegacy?: boolean }
    ) => Promise<string>
  >();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: mockListStacks,
    verifyBucketExists: mockVerifyBucketExists,
    saveState: mockSaveState,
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

const mockRegistryGetProvider = vi.fn<(resourceType: string) => unknown>();
const mockRegistryShouldSkip = vi.fn<(resourceType: string) => boolean>(() => false);
const mockRegistrySetCustomBucket = vi.fn();
// #614: drift's new code path uses `getProviderFor({resourceType, provisionedBy})`
// instead of `getProvider(type)`. Wrap the existing `getProvider` mock so
// the routing-decision shape is returned with `provisionedBy: 'sdk'`
// (legacy default; the test fixtures don't set state.provisionedBy).
const mockRegistryGetProviderFor = vi.fn<(input: { resourceType: string }) => unknown>((input) => ({
    provider: mockRegistryGetProvider(input.resourceType),
    provisionedBy: 'sdk',
  }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  // Each registry remembers the AWS scope region it was CONSTRUCTED in — a
  // provider takes its clients at construction (go-to-k/cdkd#4283) — and
  // publishes it as `awsScope.providerRegion` when it hands out a provider.
  ProviderRegistry: vi.fn(() => {
    const constructedIn = awsScope.region;
    return {
      getProvider: mockRegistryGetProvider,
      getProviderFor: (input: { resourceType: string }) => {
        awsScope.providerRegion = constructedIn;
        return mockRegistryGetProviderFor(input);
      },
      shouldSkipResource: mockRegistryShouldSkip,
      setCustomResourceResponseBucket: mockRegistrySetCustomBucket,
    };
  }),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

// PR J: drift falls back to Cloud Control API when an SDK provider does
// not implement `readCurrentState`. Mock the CC API readCurrentState so
// tests can simulate "fallback returns undefined" (drift unknown) by
// default; tests that exercise the fallback override per-call.
const mockCcReadCurrentState = vi
  .fn<(physicalId: string, logicalId: string, type: string) => Promise<Record<string, unknown> | undefined>>(async () => undefined);
// Each fallback records the AWS scope region it was CONSTRUCTED in
// (go-to-k/cdkd#4283), published as `awsScope.ccRegion` when it reads.
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => {
    const constructedIn = awsScope.region;
    return {
      readCurrentState: (...args: Parameters<typeof mockCcReadCurrentState>) => {
        awsScope.ccRegion = constructedIn;
        return mockCcReadCurrentState(...args);
      },
    };
  }),
}));

// go-to-k/cdkd#6485: the schema read-only lookup beside a Cloud Control read.
// `undefined` (schema unreadable) is the default, the comparison before it.
const mockReadOnlyPropertyPaths = vi
  .fn<(resourceType: string) => Promise<readonly string[] | undefined>>(async () => undefined);
vi.mock('../../../src/provisioning/read-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getReadOnlyPropertyPaths: (resourceType: string) => mockReadOnlyPropertyPaths(resourceType),
}));

import {
  buildReadCurrentStateContext,
  createDriftCommand,
  collectNarrowedTopLevelKeys,
  UNREADABLE_RESOURCES_MAP_ROW,
  warnIfPreV10BaselineGap,
} from '../../../src/cli/commands/drift.js';
import { STACK_REF_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

/**
 * `createDriftCommand()` returns the `drift` subcommand directly. Pass the
 * args that would follow `cdkd drift ...` on the CLI — no leading `drift`.
 *
 * Returns `{ output, error }` so callers can inspect both the printed
 * report (`writeHumanReport` runs before any `DriftDetectedError` /
 * `process.exit` sentinel) and any thrown error in the same line.
 */
async function runDrift(
  args: string[]
): Promise<{ output: string; error: unknown }> {
  const cap = captureStdout();
  let error: unknown;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(args, { from: 'user' });
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return { output: cap.output.join(''), error };
}

function makeResource(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: overrides.physicalId ?? 'phys-id',
    resourceType: overrides.resourceType ?? 'AWS::S3::Bucket',
    properties: overrides.properties ?? {},
    ...(overrides.observedProperties && { observedProperties: overrides.observedProperties }),
    ...(overrides.attributes && { attributes: overrides.attributes }),
    ...(overrides.dependencies && { dependencies: overrides.dependencies }),
    // Schema v10 (issue #2944). Conditional like its siblings: production tests
    // `=== true`, and an unmarked record must carry no such key at all.
    ...(overrides.observedBaselineRefused && {
      observedBaselineRefused: overrides.observedBaselineRefused,
    }),
    ...(overrides.observedBaselineRefusalReason && {
      observedBaselineRefusalReason: overrides.observedBaselineRefusalReason,
    }),
    ...(overrides.noEchoLeaves && { noEchoLeaves: overrides.noEchoLeaves }),
    ...(overrides.maskedPropertyFingerprints && {
      maskedPropertyFingerprints: overrides.maskedPropertyFingerprints,
    }),
  };
}

/**
 * Issue [#2944](https://github.com/go-to-k/cdkd/issues/2944), shared by the
 * `--accept` and `--revert` cases below.
 *
 * `THE-REAL-DECRYPTED-SECRET` is what AWS holds; `dev-placeholder` is what the
 * record holds after a `cdkd import` run refused to vouch for its `properties`
 * — the WRONG-BRANCH LITERAL of a downgraded `Fn::If`. Neither side carries a
 * `{{resolve:...}}` token or a mask, which is the point: the pair is
 * indistinguishable from an ordinary drifted literal, so no redaction, mask or
 * intrinsic-object guard in this file fires on it. The persisted marker is the
 * only evidence either command has.
 */
const REFUSED_PLAINTEXT = 'THE-REAL-DECRYPTED-SECRET';
const WRONG_BRANCH_LITERAL = 'dev-placeholder';

function makeState(
  resources: Record<string, ResourceState>
): { state: StackState; etag: string } {
  return {
    state: {
      version: 2,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources,
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

describe('cdkd drift', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset();
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockSaveState.mockReset();
    mockSaveState.mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockReadOnlyPropertyPaths.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    // Stub process.exit so DriftDetectedError -> exit(1) doesn't kill the test.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('quotes the --stack-region hole and describes a payload stack or region (go-to-k/cdkd#4295)', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'TestStack', region: 'us-east-1' },
      { stackName: 'TestStack', region: 'eu-west-1' },
    ]);
    const reported = (): string =>
      errorSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('has state in multiple regions')) ?? '';
    errorSpy.mockClear();
    await runDrift(['TestStack']);
    const plainMessage = reported();
    expect(plainMessage).toContain(
      "Stack 'TestStack' has state in multiple regions: us-east-1, eu-west-1. Re-run with --stack-region '<region>' to disambiguate."
    );
    for (const { value } of PASTE_PAYLOADS) {
      mockListStacks.mockResolvedValueOnce([
        { stackName: value, region: 'us-east-1' },
        { stackName: value, region: `eu${value}` },
      ]);
      errorSpy.mockClear();
      await runDrift([value]);
      const message = reported();
      expect(message, value).toContain(
        'Stack a stack name that is not a plain identifier has state in multiple regions: us-east-1, a region that is not a plain identifier.'
      );
      withPasteDir((dir) => {
        expectNoCommandBesideDisplay(message, value);
        expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
      });
    }
  }, 120_000);

  it('describes a plain region over the 255-character cap (go-to-k/cdkd#4295)', async () => {
    const long = 'a'.repeat(256);
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'TestStack', region: 'us-east-1' },
      { stackName: 'TestStack', region: long },
    ]);
    errorSpy.mockClear();
    await runDrift(['TestStack']);
    const message =
      errorSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('has state in multiple regions')) ?? '';
    expect(message).toContain('multiple regions: us-east-1, a region that is not a plain identifier.');
    expect(message).not.toContain(long);
  });

  it('prints "no drift detected" when every resource matches AWS', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('✓ TestStack (us-east-1): no drift detected');
    expect(output).toContain('1 resource checked');
    expect(output).toContain('0 unsupported');
    // No drift => no process.exit(1) — the command returns normally.
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('does not report drift on a template-undeclared key captured empty and later sibling-populated (issue #1498)', async () => {
    // Live repro shape: ECS Cluster's observed snapshot was captured BEFORE
    // the sibling ClusterCapacityProviderAssociations resource ran, so
    // CapacityProviders landed in observedProperties as [] although the
    // template never declares it. The later drift read sees the sibling's
    // attach — which must NOT be drift (CFn only compares declared props).
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Cluster1: makeResource({
          physicalId: 'my-cluster',
          resourceType: 'AWS::ECS::Cluster',
          properties: { ClusterName: 'my-cluster' },
          observedProperties: { ClusterName: 'my-cluster', CapacityProviders: [] },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ClusterName: 'my-cluster',
        CapacityProviders: ['MyCapacityProvider'],
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  describe('an undeclared bucket NotificationConfiguration (go-to-k/cdkd#5736, #5741)', () => {
    // Live repro shape: the bucket's observed baseline was captured before any
    // Custom::S3BucketNotifications ran, so it holds only the always-emitted
    // EventBridgeConfiguration. The readback then carries the custom resource's
    // QueueConfigurations. Not drift whichever stack the custom resource lives
    // in: CFn compares declared properties only.
    const queueConfig = {
      QueueConfigurations: [
        {
          Id: 'n1',
          Queue: 'arn:aws:sqs:us-east-1:123456789012:q',
          Event: 's3:ObjectCreated:*',
        },
      ],
      EventBridgeConfiguration: { EventBridgeEnabled: false },
    };
    const bucket = (properties: Record<string, unknown> = {}): ResourceState =>
      makeResource({
        physicalId: 'my-bucket',
        resourceType: 'AWS::S3::Bucket',
        properties,
        observedProperties: {
          BucketName: 'my-bucket',
          NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: false } },
          VersioningConfiguration: { Status: 'Enabled' },
        },
      });
    const notifications = (bucketName: string): ResourceState =>
      makeResource({
        physicalId: 'notif-id',
        resourceType: 'Custom::S3BucketNotifications',
        properties: {
          ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h',
          BucketName: bucketName,
          NotificationConfiguration: { QueueConfigurations: [] },
          Managed: true,
        },
      });

    it('does not report a same-stack custom resource configuration as drift (#5736)', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({ B: bucket(), BNotifications: notifications('my-bucket') })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'my-bucket',
          NotificationConfiguration: queueConfig,
          VersioningConfiguration: { Status: 'Enabled' },
        }),
      });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(output).not.toContain('QueueConfigurations');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('does not report it when no custom resource in the stack targets the bucket (#5741)', async () => {
      // The cross-stack `Bucket.fromBucketName(...).addEventNotification(...)`
      // shape: the writer lives in another stack's state (or none cdkd can
      // see), so the bucket's stack holds no custom resource naming it.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ B: bucket() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'my-bucket',
          NotificationConfiguration: queueConfig,
          VersioningConfiguration: { Status: 'Enabled' },
        }),
      });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(output).not.toContain('QueueConfigurations');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('still reports another drifted key on that bucket', async () => {
      // The control for the test above: the skip is the one key, not the
      // bucket, so the same readback with versioning changed is drift.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ B: bucket() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'my-bucket',
          NotificationConfiguration: queueConfig,
          VersioningConfiguration: { Status: 'Suspended' },
        }),
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('VersioningConfiguration.Status');
      expect(output).not.toContain('QueueConfigurations');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('still compares a NotificationConfiguration the bucket itself declares', async () => {
      // A template-declared value is compared, as CloudFormation would.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          B: bucket({ NotificationConfiguration: { EventBridgeConfiguration: {} } }),
          BNotifications: notifications('my-bucket'),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'my-bucket',
          NotificationConfiguration: queueConfig,
          VersioningConfiguration: { Status: 'Enabled' },
        }),
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('NotificationConfiguration.QueueConfigurations');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('--accept of another drifted key does not persist the live notifications (#5741)', async () => {
      // --accept writes from the detected changes, so the skipped key must not
      // reach the saved baseline either.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ B: bucket() }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'my-bucket',
          NotificationConfiguration: queueConfig,
          VersioningConfiguration: { Status: 'Suspended' },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      const observed = (
        savedState as {
          resources: Record<string, { observedProperties?: Record<string, unknown> }>;
        }
      ).resources['B']?.observedProperties;
      expect(observed?.['VersioningConfiguration']).toEqual({ Status: 'Suspended' });
      expect(observed?.['NotificationConfiguration']).toEqual({
        EventBridgeConfiguration: { EventBridgeEnabled: false },
      });
    });

    it.each([
      ['a same-stack custom resource (#5736)', true],
      ['no custom resource in the stack (#5741)', false],
    ])(
      '--revert of another drifted key sends the live notifications back unchanged: %s',
      async (_label, withCustomResource) => {
        // The destructive half of both issues: the revert must never write the
        // baseline's empty NotificationConfiguration over the live one, which
        // would delete the other writer's notifications.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState(
            withCustomResource
              ? { B: bucket(), BNotifications: notifications('my-bucket') }
              : { B: bucket() }
          )
        );
        const updateMock = vi.fn<
          (
            logicalId: string,
            physicalId: string,
            resourceType: string,
            newProperties: Record<string, unknown>,
            previousProperties: Record<string, unknown>
          ) => Promise<{ physicalId: string; wasReplaced: boolean }>
        >(async () => ({ physicalId: 'my-bucket', wasReplaced: false }));
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            BucketName: 'my-bucket',
            NotificationConfiguration: queueConfig,
            VersioningConfiguration: { Status: 'Suspended' },
          }),
          update: updateMock,
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(updateMock).toHaveBeenCalledTimes(1);
        const [logicalId, , , newProps, previousProps] = updateMock.mock.calls[0]!;
        expect(logicalId).toBe('B');
        expect(newProps['VersioningConfiguration']).toEqual({ Status: 'Enabled' });
        expect(newProps['NotificationConfiguration']).toEqual(queueConfig);
        expect(previousProps['NotificationConfiguration']).toEqual(queueConfig);
      }
    );
  });

  describe('an undeclared event bus Policy (go-to-k/cdkd#6323)', () => {
    // Live repro shape: a bus update re-captured the policy a sibling
    // AWS::Events::EventBusPolicy had written; the sibling's next statement
    // change (an added Condition) landed after it, so the baseline is stale.
    const statement = (condition: boolean): Record<string, unknown> => ({
      Sid: 'stmt',
      Effect: 'Allow',
      Principal: { AWS: 'arn:aws:iam::123456789012:root' },
      Action: 'events:PutEvents',
      Resource: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus',
      ...(condition
        ? { Condition: { StringEquals: { 'aws:PrincipalAccount': '123456789012' } } }
        : {}),
    });
    const policy = (condition: boolean): Record<string, unknown> => ({
      Version: '2012-10-17',
      Statement: [statement(condition)],
    });
    const bus = (properties: Record<string, unknown> = { Name: 'my-bus' }): ResourceState =>
      makeResource({
        physicalId: 'my-bus',
        resourceType: 'AWS::Events::EventBus',
        properties,
        observedProperties: {
          Name: 'my-bus',
          Description: 'v1',
          Policy: policy(false),
        },
      });
    const busPolicy: ResourceState = makeResource({
      physicalId: 'stmt',
      resourceType: 'AWS::Events::EventBusPolicy',
      properties: { EventBusName: 'my-bus', StatementId: 'stmt', Statement: statement(true) },
    });
    const liveBus = (description: string): Record<string, unknown> => ({
      Name: 'my-bus',
      Description: description,
      Policy: policy(true),
    });

    it('does not report the sibling-written policy as drift', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Bus: bus(), BusPolicy: busPolicy }));
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::Events::EventBus'
          ? { readCurrentState: async () => liveBus('v1') }
          : { readCurrentState: async () => ({ ...busPolicy.properties }) }
      );

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(output).not.toContain('Policy.Statement');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('still compares a Policy the bus itself declares', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({ Bus: bus({ Name: 'my-bus', Policy: policy(false) }) })
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => liveBus('v1') });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('Policy.Statement');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('--revert of another drifted key sends the live policy back unchanged', async () => {
      // The destructive half: the revert must never write the stale baseline
      // policy (no Condition) over the live one.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Bus: bus(), BusPolicy: busPolicy }));
      const updateMock = vi.fn<
        (
          logicalId: string,
          physicalId: string,
          resourceType: string,
          newProperties: Record<string, unknown>,
          previousProperties: Record<string, unknown>
        ) => Promise<{ physicalId: string; wasReplaced: boolean }>
      >(async () => ({ physicalId: 'my-bus', wasReplaced: false }));
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::Events::EventBus'
          ? { readCurrentState: async () => liveBus('changed out of band'), update: updateMock }
          : { readCurrentState: async () => ({ ...busPolicy.properties }) }
      );

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      expect(updateMock).toHaveBeenCalledTimes(1);
      const [logicalId, , , newProps] = updateMock.mock.calls[0]!;
      expect(logicalId).toBe('Bus');
      expect(newProps['Description']).toBe('v1');
      expect(newProps['Policy']).toEqual(policy(true));
    });
  });

  // go-to-k/cdkd#6485: a Cloud Control model's read-only `UpdateTime` is in the
  // observed baseline and changes on every update.
  describe('schema read-only paths of a Cloud Control readback', () => {
    const tracker = (properties: Record<string, unknown> = { TrackerName: 't', Description: 'v2' }) =>
      makeResource({
        physicalId: 't',
        resourceType: 'AWS::Location::Tracker',
        properties,
        observedProperties: {
          TrackerName: 't',
          Description: 'v2',
          UpdateTime: '2026-11-17T05:03:33.485Z',
          Arn: 'arn:aws:geo:us-east-1:123456789012:tracker/t',
        },
      });
    const live = {
      TrackerName: 't',
      Description: 'oob',
      UpdateTime: '2026-11-17T05:08:47.591Z',
      Arn: 'arn:aws:geo:us-east-1:123456789012:tracker/t',
    };

    it('reports the real drift and not the read-only timestamp', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(['UpdateTime', 'Arn', 'CreateTime']);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Tracker: tracker() }));
      mockRegistryGetProvider.mockReturnValue({});
      mockCcReadCurrentState.mockResolvedValue({ ...live });

      const { output } = await runDrift(['TestStack', '--json']);

      const [report] = JSON.parse(output) as Array<{
        drifted: Array<{ changes: Array<{ path: string }> }>;
      }>;
      expect(report!.drifted.flatMap((d) => d.changes.map((c) => c.path))).toEqual([
        'Description',
      ]);
      expect(mockReadOnlyPropertyPaths).toHaveBeenCalledWith('AWS::Location::Tracker');
    });

    it('--revert sends the live timestamp, so the patch carries only the drifted key', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(['UpdateTime', 'Arn']);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Tracker: tracker() }));
      const updateMock = vi.fn<
        (
          logicalId: string,
          physicalId: string,
          resourceType: string,
          newProperties: Record<string, unknown>,
          previousProperties: Record<string, unknown>
        ) => Promise<{ physicalId: string; wasReplaced: boolean }>
      >(async () => ({ physicalId: 't', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({ update: updateMock });
      mockCcReadCurrentState.mockResolvedValue({ ...live });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      expect(updateMock).toHaveBeenCalledTimes(1);
      const [, , , newProps, previousProps] = updateMock.mock.calls[0]!;
      expect(newProps['Description']).toBe('v2');
      expect(newProps['UpdateTime']).toBe(previousProps['UpdateTime']);
    });

    it('still compares a read-only path the template declares', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(['UpdateTime']);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Tracker: tracker({ TrackerName: 't', Description: 'v2', UpdateTime: 'declared' }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});
      mockCcReadCurrentState.mockResolvedValue({ ...live });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).toContain('"UpdateTime"');
    });

    it('compares every key when the schema cannot be read', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(undefined);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Tracker: tracker() }));
      mockRegistryGetProvider.mockReturnValue({});
      mockCcReadCurrentState.mockResolvedValue({ ...live });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(output).toContain('"UpdateTime"');
    });

    it('skips them for a Cloud Control routed record, whose provider reads it (the live repro)', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(['UpdateTime']);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({ Tracker: { ...tracker(), provisionedBy: 'cc-api' } })
      );
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({ ...live }) });
      mockRegistryGetProviderFor.mockImplementationOnce((input) => ({
        provider: mockRegistryGetProvider(input.resourceType),
        provisionedBy: 'cc-api',
      }));

      const { output } = await runDrift(['TestStack', '--json']);

      expect(mockReadOnlyPropertyPaths).toHaveBeenCalledWith('AWS::Location::Tracker');
      expect(output).toContain('"Description"');
      expect(output).not.toContain('"UpdateTime"');
    });

    it('makes no lookup for a deny-listed fallback type, which is never read', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Denied: makeResource({ resourceType: 'AWS::Test::DenyListed' }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});

      await runDrift(['TestStack', '--json']);

      expect(mockReadOnlyPropertyPaths).not.toHaveBeenCalled();
    });

    it('does not look the schema up for a provider-owned read', async () => {
      mockReadOnlyPropertyPaths.mockResolvedValue(['UpdateTime']);
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(makeState({ Tracker: tracker() }));
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({ ...live }) });

      const { output } = await runDrift(['TestStack', '--json']);

      expect(mockReadOnlyPropertyPaths).not.toHaveBeenCalled();
      expect(output).toContain('"UpdateTime"');
    });
  });

  it('still reports drift on an undeclared key captured with a REAL value that later changed', async () => {
    // The observed baseline's extra power over CFn drift stays: an AWS-side
    // default captured with a real value at deploy time IS compared, so a
    // console-side change to it surfaces.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Cluster1: makeResource({
          physicalId: 'my-cluster',
          resourceType: 'AWS::ECS::Cluster',
          properties: { ClusterName: 'my-cluster' },
          observedProperties: {
            ClusterName: 'my-cluster',
            ClusterSettings: [{ Name: 'containerInsights', Value: 'disabled' }],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        ClusterName: 'my-cluster',
        ClusterSettings: [{ Name: 'containerInsights', Value: 'enabled' }],
      }),
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('drift detected');
    expect(output).toContain('ClusterSettings');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('reports drifted properties with +/- diff lines and exits 1', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
    });

    const { output, error } = await runDrift(['TestStack']);

    // Drift detected — error-handler called process.exit(1) which our
    // stub turned into a thrown sentinel.
    expect((error as Error).message).toBe('__exit__');
    expect(output).toContain('⚠ TestStack (us-east-1): drift detected on 1 resource');
    expect(output).toContain('~ Bucket1 (AWS::S3::Bucket)');
    expect(output).toContain('- VersioningConfiguration.Status: Enabled');
    expect(output).toContain('+ VersioningConfiguration.Status: Suspended');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('uses observedProperties as baseline when present (catches console-side changes to keys not in template)', async () => {
    // Simulates a v3 state record: deploy captured AWS-current
    // properties into observedProperties, including a `Tags` key the
    // user did not set in their CDK template. A console-side change
    // to that key must surface as drift even though `properties` has
    // no Tags key. NOTE (issue #1498): the captured value must be
    // NON-empty for the key to stay comparable — an undeclared key
    // captured EMPTY is treated as sibling-/AWS-managed and skipped
    // (see the dedicated #1498 tests above), matching CFn's
    // declared-properties-only comparison for that class.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
          observedProperties: { BucketName: 'b', Tags: [{ Key: 'env', Value: 'dev' }] },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        BucketName: 'b',
        Tags: [{ Key: 'env', Value: 'prod' }],
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect((error as Error | undefined)?.message).toBe('__exit__');
    expect(output).toContain('drift detected on 1 resource');
    expect(output).toContain('~ Bucket1 (AWS::S3::Bucket)');
    expect(output).toContain('Tags');
  });

  it('detects a console-side key add inside a map-shaped property (union-walk via observedProperties baseline)', async () => {
    // The headline regression case for the union-walk wiring: Lambda
    // `Environment.Variables` started with `{FOO: 'bar'}` at deploy
    // (observed records that). User adds `EXTRA` via the console.
    // observedProperties is present, so drift.ts passes
    // unionWalkObjects=true to calculateResourceDrift, which walks the
    // union of state+aws keys when descending into nested objects.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fn1: makeResource({
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Environment: { Variables: { FOO: 'bar' } } },
          observedProperties: { Environment: { Variables: { FOO: 'bar' } } },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { FOO: 'bar', EXTRA: 'hacked' } },
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect((error as Error | undefined)?.message).toBe('__exit__');
    expect(output).toContain('drift detected on 1 resource');
    expect(output).toContain('Environment.Variables.EXTRA');
    expect(output).toContain('hacked');
  });

  it('does NOT detect a console-side key add when falling back to the properties baseline (v2 state semantics preserved)', async () => {
    // Symmetric guard: when observedProperties is absent (v2 fallback),
    // drift.ts must NOT pass unionWalkObjects=true — otherwise AWS-side
    // defaults the user did not template would fire false positives on
    // every clean run for v2-state stacks. The same map-key add that
    // surfaces in the previous test must stay invisible here.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fn1: makeResource({
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Environment: { Variables: { FOO: 'bar' } } },
          // observedProperties intentionally omitted -> properties fallback.
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        Environment: { Variables: { FOO: 'bar', EXTRA: 'hacked' } },
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  it('falls back to properties baseline when observedProperties is absent (older state files)', async () => {
    // Pre-v3 state record (or a provider with no readCurrentState
    // capture): no observedProperties. Drift comparator must keep its
    // pre-v3 behaviour and only compare keys present in `properties`.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
          // observedProperties intentionally omitted.
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS-side has tags now, but cdkd state has no Tags key in
      // properties — fallback baseline = properties = no Tags = no drift.
      readCurrentState: async () => ({
        BucketName: 'b',
        Tags: [{ Key: 'env', Value: 'prod' }],
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  // Issue #1643. These two pin the WIRING of `canonicalizeIpProtocols` into
  // this command — the pure module's own suite cannot, and deleting the call
  // in drift.ts left every other test green. The baseline is deliberately the
  // `properties` fallback: a fresh deploy captures `observedProperties` from
  // the same AWS read, so both sides already hold AWS's spelling and the pass
  // is a no-op there. The population this fix is FOR is the one whose baseline
  // is the user's template (state written before observed-capture, or a
  // provider with no readCurrentState).
  it('does not report drift when the template holds a numeric IpProtocol and AWS reports its name (#1643)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Sg1: makeResource({
          physicalId: 'sg-1',
          resourceType: 'AWS::EC2::SecurityGroup',
          // Template spelling, no observedProperties -> properties fallback.
          properties: {
            SecurityGroupIngress: [{ IpProtocol: '6', FromPort: 443, ToPort: 443 }],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        SecurityGroupIngress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443 }],
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  it('still reports a REAL protocol change on the same path (#1643 does not blanket-absorb)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Sg1: makeResource({
          physicalId: 'sg-1',
          resourceType: 'AWS::EC2::SecurityGroup',
          properties: {
            SecurityGroupIngress: [{ IpProtocol: '6', FromPort: 443, ToPort: 443 }],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // udp is a genuinely different protocol, not another spelling of tcp.
      readCurrentState: async () => ({
        SecurityGroupIngress: [{ IpProtocol: 'udp', FromPort: 443, ToPort: 443 }],
      }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeDefined();
    expect(output).toContain('SecurityGroupIngress');
  });

  it('skips state property paths declared by getDriftUnknownPaths so they never fire false drift', async () => {
    // Mirrors Lambda's `Code` problem: state holds the asset key, but
    // `GetFunction` returns a pre-signed URL — so without ignore-paths the
    // resource would always report drift on `Code`.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fn1: makeResource({
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: {
            Code: { S3Bucket: 'b', S3Key: 'k.zip' },
            MemorySize: 128,
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS-side snapshot omits `Code` (matches the real Lambda provider).
      readCurrentState: async () => ({ MemorySize: 128 }),
      getDriftUnknownPaths: () => ['Code'],
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    expect(output).not.toContain('Code');
  });

  it('passes the resource properties to getDriftUnknownPaths so a provider can scope the path per resource (issue #1602)', async () => {
    // The #1602 shape: API Gateway V2 `TlsConfig` is readable only on a
    // VPC_LINK integration, so the provider needs the resource's own
    // ConnectionType to decide. Deleting the `resource.properties` argument
    // in src/cli/commands/drift.ts must fail this test.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Int1: makeResource({
          physicalId: 'int-1',
          resourceType: 'AWS::ApiGatewayV2::Integration',
          properties: {
            ApiId: 'api',
            IntegrationType: 'HTTP_PROXY',
            ConnectionType: 'INTERNET',
            TlsConfig: { ServerNameToVerify: 'backend.example.com' },
          },
          // go-to-k/cdkd#7061: the record's own provenance reaches the provider.
          noEchoLeaves: [['ApiId']],
          maskedPropertyFingerprints: { IntegrationType: 'sha256:00' },
        }),
      })
    );
    // Mirrors the REAL provider's contract, including the "no usable bag ->
    // compare" default. That default is what makes the `no drift detected`
    // assertion below revert-sensitive too: drop the argument in drift.ts and
    // this fake returns [], so TlsConfig is compared and drift IS reported.
    const getDriftUnknownPaths = vi.fn((_type: string, properties?: Record<string, unknown>) =>
      properties !== undefined &&
      Object.keys(properties).length > 0 &&
      properties['ConnectionType'] !== 'VPC_LINK'
        ? ['TlsConfig']
        : []
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS never returns TlsConfig for a public integration.
      readCurrentState: async () => ({
        ApiId: 'api',
        IntegrationType: 'HTTP_PROXY',
        ConnectionType: 'INTERNET',
      }),
      getDriftUnknownPaths,
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(getDriftUnknownPaths).toHaveBeenCalledWith(
      'AWS::ApiGatewayV2::Integration',
      expect.objectContaining({ ConnectionType: 'INTERNET' }),
      // go-to-k/cdkd#7061: the record's own secrecy provenance, as stored.
      { noEchoLeaves: [['ApiId']], maskedPropertyFingerprints: { IntegrationType: 'sha256:00' } }
    );
    expect(output).toContain('no drift detected');
    expect(output).not.toContain('TlsConfig');
  });

  // Issue #1096 item 1. These drive the REAL command path (runDriftForStack ->
  // calculateResourceDrift), not calculateResourceDrift directly, so they
  // actually exercise the `provider.getDriftUnorderedPaths` call site and the
  // `useObserved` baseline branch. Deleting either the provider call or the
  // `unorderedPaths` argument in src/cli/commands/drift.ts must fail these.
  it('sorts plain-string arrays declared by getDriftUnorderedPaths (observedProperties baseline)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fs1: makeResource({
          physicalId: 'fs-1',
          resourceType: 'AWS::FSx::FileSystem',
          properties: {
            WindowsConfiguration: { Aliases: ['a.example.com', 'b.example.com'] },
          },
          // Present => the observed baseline branch (unionWalkObjects: true).
          observedProperties: {
            WindowsConfiguration: { Aliases: ['a.example.com', 'b.example.com'] },
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS returns the same set in a different order.
      readCurrentState: async () => ({
        WindowsConfiguration: { Aliases: ['b.example.com', 'a.example.com'] },
      }),
      getDriftUnorderedPaths: () => ['WindowsConfiguration.Aliases'],
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  it('sorts plain-string arrays declared by getDriftUnorderedPaths (properties-fallback baseline)', async () => {
    // The load-bearing case for putting the sort in the shared normalizer.
    // observedProperties is ABSENT, so the baseline is the user's TEMPLATE
    // order. Sorting only inside the provider's readCurrentState would
    // manufacture drift here instead of removing it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fs1: makeResource({
          physicalId: 'fs-1',
          resourceType: 'AWS::FSx::FileSystem',
          // Template order, deployed before observed-capture.
          properties: {
            WindowsConfiguration: { Aliases: ['b.example.com', 'a.example.com'] },
          },
          // observedProperties intentionally omitted.
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        WindowsConfiguration: { Aliases: ['a.example.com', 'b.example.com'] },
      }),
      getDriftUnorderedPaths: () => ['WindowsConfiguration.Aliases'],
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  it('still reports a reorder as drift when the provider declares no unordered paths', async () => {
    // Negative control for the two tests above: identical fixture minus the
    // getDriftUnorderedPaths declaration. Proves the clean result there comes
    // from the declaration being threaded through, not from some other
    // normalization pass swallowing the reorder.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Fs1: makeResource({
          physicalId: 'fs-1',
          resourceType: 'AWS::FSx::FileSystem',
          properties: {
            WindowsConfiguration: { Aliases: ['a.example.com', 'b.example.com'] },
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        WindowsConfiguration: { Aliases: ['b.example.com', 'a.example.com'] },
      }),
      // No getDriftUnorderedPaths.
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('WindowsConfiguration.Aliases');
  });

  // Issue #1783. Same rules as the #1096 block above: these drive the REAL
  // command path, so they exercise the provider call site AND the matcher.
  // The DynamoDB Table shape the leaf-only form exists for — the index LIST is
  // an unordered set keyed by IndexName, each index's KeySchema is
  // order-SIGNIFICANT (HASH before RANGE).
  const indexes = (order: 'ab' | 'ba', keySchema: 'hash-first' | 'range-first' = 'hash-first') => {
    const keys =
      keySchema === 'hash-first'
        ? [
            { AttributeName: 'author', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ]
        : [
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
            { AttributeName: 'author', KeyType: 'HASH' },
          ];
    const byAuthor = { IndexName: 'byAuthor', KeySchema: keys };
    const byStatus = {
      IndexName: 'byStatus',
      KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }],
    };
    return order === 'ab' ? [byAuthor, byStatus] : [byStatus, byAuthor];
  };

  it('sorts a leaf-only declared array without descending into its elements (issue #1783)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: indexes('ab') },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // AWS returns the same two indexes in the other order.
      readCurrentState: async () => ({ GlobalSecondaryIndexes: indexes('ba') }),
      getDriftUnorderedPaths: () => ['GlobalSecondaryIndexes[]'],
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
  });

  it('still DETECTS a per-index KeySchema reorder under a leaf-only declaration (issue #1783)', async () => {
    // The load-bearing half: `KeySchema` is order-significant (HASH before
    // RANGE), so the declaration must not reach inside the elements. Swap the
    // subtree form back in and this drift is silently sorted away.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: indexes('ab') },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ GlobalSecondaryIndexes: indexes('ab', 'range-first') }),
      getDriftUnorderedPaths: () => ['GlobalSecondaryIndexes[]'],
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('GlobalSecondaryIndexes');
  });

  it('the SUBTREE form HIDES that KeySchema reorder — the behavior #1783 could not accept', async () => {
    // Negative control for the test above, and the reason the leaf-only form
    // had to exist: identical fixture, declaration spelled without `[]`.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: indexes('ab') },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ GlobalSecondaryIndexes: indexes('ab', 'range-first') }),
      getDriftUnorderedPaths: () => ['GlobalSecondaryIndexes'],
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('no drift detected');
  });

  // Issue #1784: the provider-declared BOTH-SIDES canonicalizer, for a
  // difference no ignore-path can express — a member of an ARRAY ELEMENT.
  it('applies canonicalizeDriftProperties to BOTH sides so an old baseline converges (issue #1784)', async () => {
    // The real shape: a pre-fix `observedProperties` record froze an
    // AWS-managed per-index member (`ItemCount`) that the readback no longer
    // emits. It sits inside an array element, so `ignorePaths` could only
    // suppress the WHOLE index list — i.e. never detect an index change again.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] },
          observedProperties: {
            GlobalSecondaryIndexes: [{ IndexName: 'byAuthor', ItemCount: 42 }],
          },
        }),
      })
    );
    const canonicalizeDriftProperties = vi.fn(
      (_type: string, properties: Record<string, unknown>) => {
        const list = properties['GlobalSecondaryIndexes'];
        if (!Array.isArray(list)) return properties;
        return {
          ...properties,
          GlobalSecondaryIndexes: list.map((index) => {
            const { ItemCount: _dropped, ...rest } = index as Record<string, unknown>;
            return rest;
          }),
        };
      }
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] }),
      canonicalizeDriftProperties,
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    // BOTH sides, not just the readback — one-sided normalization is the
    // mistake drift-normalize.ts's header records.
    expect(canonicalizeDriftProperties).toHaveBeenCalledTimes(2);
    const bags = canonicalizeDriftProperties.mock.calls.map((call) => call[1]);
    expect(bags.some((bag) => JSON.stringify(bag).includes('ItemCount'))).toBe(true);
    expect(bags.some((bag) => !JSON.stringify(bag).includes('ItemCount'))).toBe(true);
  });

  it('reports that stranded array member as drift when the provider declares no canonicalizer', async () => {
    // Negative control: identical fixture minus the hook. Proves the clean
    // result above comes from the hook being threaded through both sides.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] },
          observedProperties: {
            GlobalSecondaryIndexes: [{ IndexName: 'byAuthor', ItemCount: 42 }],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] }),
      // No canonicalizeDriftProperties.
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('GlobalSecondaryIndexes');
  });

  it('keeps a REAL index change visible through canonicalizeDriftProperties (issue #1784)', async () => {
    // The trade the hook exists to avoid: suppressing the whole array. Same
    // canonicalizer, but AWS also dropped an index — that must still report.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: {
            GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }, { IndexName: 'byStatus' }],
          },
          observedProperties: {
            GlobalSecondaryIndexes: [
              { IndexName: 'byAuthor', ItemCount: 42 },
              { IndexName: 'byStatus', ItemCount: 7 },
            ],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // Out-of-band: byStatus was deleted in the console.
      readCurrentState: async () => ({ GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] }),
      canonicalizeDriftProperties: (_type: string, properties: Record<string, unknown>) => {
        const list = properties['GlobalSecondaryIndexes'];
        if (!Array.isArray(list)) return properties;
        return {
          ...properties,
          GlobalSecondaryIndexes: list.map((index) => {
            const { ItemCount: _dropped, ...rest } = index as Record<string, unknown>;
            return rest;
          }),
        };
      },
    });

    const { output } = await runDrift(['TestStack']);

    expect(output).toContain('GlobalSecondaryIndexes');
  });

  it('--accept PERSISTS the canonicalized value, not the raw AWS one (issue #1784)', async () => {
    // Pins the asymmetry the seam's docs now state explicitly: `--revert`
    // diffs against the RAW `awsProperties`, but `--accept` writes each
    // change's `awsValue`, which comes from the CANONICALIZED bags. So on a
    // path that still drifts after canonicalization, the stripped shape is
    // what lands in observedProperties. The first cut of this PR documented
    // the opposite; a reviewer caught it, and this test is what stops the
    // claim from silently drifting back.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Table1: makeResource({
          physicalId: 'table-1',
          resourceType: 'AWS::DynamoDB::Table',
          properties: { GlobalSecondaryIndexes: [{ IndexName: 'byAuthor' }] },
          observedProperties: {
            GlobalSecondaryIndexes: [{ IndexName: 'byAuthor', ItemCount: 42 }],
          },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      // A REAL change (the index was renamed out of band) alongside the
      // AWS-managed member the canonicalizer strips — so the path still
      // drifts and --accept has something to write.
      readCurrentState: async () => ({
        GlobalSecondaryIndexes: [{ IndexName: 'byEditor', ItemCount: 99 }],
      }),
      canonicalizeDriftProperties: (_type: string, properties: Record<string, unknown>) => {
        const list = properties['GlobalSecondaryIndexes'];
        if (!Array.isArray(list)) return properties;
        return {
          ...properties,
          GlobalSecondaryIndexes: list.map((index) => {
            const { ItemCount: _dropped, ...rest } = index as Record<string, unknown>;
            return rest;
          }),
        };
      },
    });

    await runDrift(['TestStack', '--accept', '--yes']);

    expect(mockSaveState).toHaveBeenCalledTimes(1);
    const [, , savedState] = mockSaveState.mock.calls[0]!;
    const persisted = (
      savedState as {
        resources: Record<string, { observedProperties?: Record<string, unknown> }>;
      }
    ).resources['Table1']?.observedProperties?.['GlobalSecondaryIndexes'];
    // The real change landed ...
    expect(persisted).toEqual([{ IndexName: 'byEditor' }]);
    // ... and the stripped member did NOT come back with it.
    expect(JSON.stringify(persisted)).not.toContain('ItemCount');
  });

  // Issue #3573: the provider's PAIR canonicalizer, for a rule that reads the
  // baseline to decide what the readback means.
  describe('canonicalizeDriftPair (issue #3573)', () => {
    const legacyBaseline = {
      Replicas: [{ Region: 'eu-west-1', Tags: [] }],
    };
    const readback = {
      Replicas: [
        { Region: 'eu-west-1', Tags: [] },
        { Region: 'us-east-1', Tags: [] },
      ],
    };
    function stageGlobalTable(): void {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Table1: makeResource({
            physicalId: 'table-1',
            resourceType: 'AWS::DynamoDB::GlobalTable',
            properties: readback,
            observedProperties: legacyBaseline,
          }),
        })
      );
    }

    it('compares the bags the pair hook returns, handed the per-side output', async () => {
      stageGlobalTable();
      const canonicalizeDriftPair = vi.fn(
        async (
          _type: string,
          baseline: Record<string, unknown>,
          aws: Record<string, unknown>
        ) => ({
          baseline,
          aws: {
            ...aws,
            Replicas: (aws['Replicas'] as Array<Record<string, unknown>>).filter(
              (entry) => entry['Region'] !== 'us-east-1'
            ),
          },
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => readback,
        // Marks each bag, so the pair hook's inputs prove the per-side pass ran first.
        canonicalizeDriftProperties: (_type: string, properties: Record<string, unknown>) => ({
          ...properties,
          Marked: true,
        }),
        canonicalizeDriftPair,
      });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(canonicalizeDriftPair).toHaveBeenCalledTimes(1);
      const [type, baseline, aws] = canonicalizeDriftPair.mock.calls[0]!;
      expect(type).toBe('AWS::DynamoDB::GlobalTable');
      expect(baseline).toEqual({ ...legacyBaseline, Marked: true });
      expect(aws).toEqual({ ...readback, Marked: true });
    });

    it('a CodeBuild baseline without S3Logs.EncryptionDisabled is clean against a live false, and a live true still drifts (go-to-k/cdkd#6659)', async () => {
      const { canonicalizeDriftPair } =
        await import('../../../src/provisioning/providers/codebuild/drift.js');
      const logs = (s3: Record<string, unknown>) => ({
        Name: 'p',
        LogsConfig: { CloudWatchLogs: { Status: 'ENABLED' }, S3Logs: s3 },
      });
      for (const [live, expectDrift] of [
        [false, false],
        [true, true],
      ] as const) {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Project: makeResource({
              physicalId: 'p',
              resourceType: 'AWS::CodeBuild::Project',
              properties: { Name: 'p' },
              observedProperties: logs({ Status: 'DISABLED' }),
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => logs({ Status: 'DISABLED', EncryptionDisabled: live }),
          canonicalizeDriftPair: async (
            type: string,
            baseline: Record<string, unknown>,
            aws: Record<string, unknown>
          ) => canonicalizeDriftPair(type, baseline, aws),
        });

        const { output } = await runDrift(['TestStack']);

        if (expectDrift) {
          expect(output).toContain('LogsConfig.S3Logs.EncryptionDisabled');
        } else {
          expect(output).toContain('no drift detected');
        }
      }
    });

    it('hands the pair hook the recorded properties, on detection and on --revert (issue #3777)', async () => {
      // A rule keyed on what the template DECLARED (the Table's per-member
      // WarmThroughput trim) needs the recorded bag; a distinct marker proves
      // it is `properties`, not either comparison side.
      const recorded = { ...readback, RecordedMarker: 'properties' };
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Table1: makeResource({
            physicalId: 'table-1',
            resourceType: 'AWS::DynamoDB::GlobalTable',
            properties: recorded,
            observedProperties: legacyBaseline,
          }),
        })
      );
      const seen: unknown[] = [];
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => driftedReadback,
        canonicalizeDriftPair: async (
          _type: string,
          baseline: Record<string, unknown>,
          aws: Record<string, unknown>,
          properties?: Record<string, unknown>
        ) => {
          seen.push(properties);
          return { baseline, aws };
        },
        update: vi.fn(async () => ({ physicalId: 'table-1', wasReplaced: false })),
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      // Detection, the deploy-sent guard's template comparison, and the revert's desired bag.
      expect(seen).toEqual([recorded, recorded, recorded]);
    });

    /** A pair hook that completes a baseline lacking us-east-1 from the readback. */
    const completingPairHook = async (
      _type: string,
      baseline: Record<string, unknown>,
      aws: Record<string, unknown>
    ) => {
      const isLocal = (entry: unknown) =>
        (entry as Record<string, unknown>)['Region'] === 'us-east-1';
      const recorded = baseline['Replicas'] as unknown[];
      const live = (aws['Replicas'] as unknown[]).find(isLocal);
      if (recorded.some(isLocal) || live === undefined) return { baseline, aws };
      return { baseline: { ...baseline, Replicas: [...recorded, live] }, aws };
    };
    const driftedReadback = {
      Replicas: [
        { Region: 'eu-west-1', Tags: [{ Key: 'oob', Value: 'x' }] },
        { Region: 'us-east-1', Tags: [{ Key: 'side', Value: 'local' }] },
      ],
    };

    it('--revert sends the desired bag the pair hook returns', async () => {
      // Without this the legacy record (no us-east-1 entry) is the desired
      // side, and a provider reads every local-replica member as REMOVED.
      stageGlobalTable();
      const updateMock = vi.fn(async () => ({ physicalId: 'table-1', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => driftedReadback,
        canonicalizeDriftPair: completingPairHook,
        update: updateMock,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      expect(updateMock).toHaveBeenCalledTimes(1);
      const [, , , newProps, previousProps] = updateMock.mock.calls[0]! as unknown as [
        string,
        string,
        string,
        Record<string, unknown>,
        Record<string, unknown>,
      ];
      expect(newProps['Replicas']).toEqual([
        { Region: 'eu-west-1', Tags: [] },
        { Region: 'us-east-1', Tags: [{ Key: 'side', Value: 'local' }] },
      ]);
      expect(previousProps).toEqual(driftedReadback);
    });

    it('--accept persists the readback side, so a legacy record heals', async () => {
      stageGlobalTable();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => driftedReadback,
        canonicalizeDriftPair: completingPairHook,
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      const persisted = (
        savedState as {
          resources: Record<string, { observedProperties?: Record<string, unknown> }>;
        }
      ).resources['Table1']?.observedProperties?.['Replicas'];
      expect(persisted).toEqual(driftedReadback.Replicas);
    });

    it('reports the same pair as drift when the provider declares no pair hook', async () => {
      // Negative control: identical fixture minus the hook.
      stageGlobalTable();
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => readback });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('Replicas');
    });
  });

  describe('a key the baseline records at its default by omitting it (go-to-k/cdkd#5399)', () => {
    // A GlobalTable captured on the AWS owned key: the readback has no
    // `SSESpecification`. Moved out of band to a customer managed key.
    const recordedOff = { TableName: 'table-1', BillingMode: 'PAY_PER_REQUEST' };
    const movedToCmk = {
      ...recordedOff,
      SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
    };
    const absentMeansDefault = (_type: string, properties: Record<string, unknown>) =>
      properties['SSESpecification'] === undefined ? ['SSESpecification'] : [];
    function stageTable(record: { observedProperties?: Record<string, unknown> }): void {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Table1: makeResource({
            physicalId: 'table-1',
            resourceType: 'AWS::DynamoDB::GlobalTable',
            properties: { TableName: 'table-1' },
            ...record,
          }),
        })
      );
    }
    const sentBag = (updateMock: ReturnType<typeof vi.fn>): Record<string, unknown> =>
      (updateMock.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>])[3];

    it('reports the key the AWS side gained', async () => {
      stageTable({ observedProperties: recordedOff });
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => movedToCmk,
        getDriftAbsentMeansDefaultKeys: absentMeansDefault,
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toMatch(/- SSESpecification: undefined\n/);
      expect(output).toMatch(/\+ SSESpecification: \{"SSEEnabled":true,"SSEType":"KMS"\}/);
    });

    it('--revert sends the key absent, with the AWS side as the previous one', async () => {
      stageTable({ observedProperties: recordedOff });
      const updateMock = vi.fn(async () => ({ physicalId: 'table-1', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => movedToCmk,
        getDriftAbsentMeansDefaultKeys: absentMeansDefault,
        update: updateMock,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      expect(updateMock).toHaveBeenCalledTimes(1);
      const sent = sentBag(updateMock);
      expect(Object.keys(sent)).not.toContain('SSESpecification');
      expect(sent).toEqual(recordedOff);
      expect(
        (updateMock.mock.calls[0] as unknown as unknown[])[4]
      ).toEqual(movedToCmk);
    });

    it('--accept records the key the AWS side holds', async () => {
      stageTable({ observedProperties: recordedOff });
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => movedToCmk,
        getDriftAbsentMeansDefaultKeys: absentMeansDefault,
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      expect(
        (savedState as { resources: Record<string, { observedProperties?: unknown }> }).resources[
          'Table1'
        ]?.observedProperties
      ).toEqual(movedToCmk);
    });

    it('is not drift while the AWS side lacks the key too', async () => {
      stageTable({ observedProperties: recordedOff });
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => recordedOff,
        getDriftAbsentMeansDefaultKeys: absentMeansDefault,
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('no drift detected');
    });

    it('compares nothing new for a provider without the hook, or a hook returning no key', async () => {
      for (const hook of [undefined, () => []]) {
        stageTable({ observedProperties: recordedOff });
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => movedToCmk,
          ...(hook !== undefined && { getDriftAbsentMeansDefaultKeys: hook }),
        });

        const { output } = await runDrift(['TestStack']);

        expect(output).toContain('no drift detected');
      }
    });

    it('does not consult the hook for a record without an observed baseline', async () => {
      stageTable({});
      const hook = vi.fn(absentMeansDefault);
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => movedToCmk,
        getDriftAbsentMeansDefaultKeys: hook,
      });

      const { output } = await runDrift(['TestStack']);

      expect(hook).not.toHaveBeenCalled();
      expect(output).toContain('no drift detected');
    });
  });

  it('silently skips `Custom::*` resource types (drift not applicable, issue #323)', async () => {
    // Originally: when a stack contains a `Custom::*` resource (e.g.
    // CDK's S3 auto-delete-objects helper), the provider has no
    // readCurrentState so drift falls back to the Cloud Control API,
    // which rejects the type pattern with `ValidationException`. The
    // first fix short-circuited Custom::* to "drift unknown" so the
    // user can still drift the rest of the stack.
    // Issue #323: "drift unknown" for Custom::* was actionable
    // noise — drift on a Custom Resource would require re-invoking
    // its handler Lambda (out of scope for `cdkd drift`), so the
    // outcome is now silent (`kind: 'skipped'`) and not surfaced in
    // the human report. CC API fallback is still bypassed.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        AutoDelete: makeResource({
          resourceType: 'Custom::S3AutoDeleteObjects',
          properties: { ServiceToken: 'arn:aws:lambda:...:fn' },
        }),
      })
    );
    // Provider lookup is bypassed entirely for Custom::* now.
    mockCcReadCurrentState.mockImplementation(() => {
      throw new Error('CC API should not be called for Custom::* types');
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    expect(output).toContain('no drift detected');
    // Custom::* is silently skipped — does NOT appear in the report.
    expect(output).not.toContain('? AutoDelete');
    expect(output).not.toContain('Custom::S3AutoDeleteObjects');
    expect(mockCcReadCurrentState).not.toHaveBeenCalled();
  });

  /**
   * The COUNT the report prints, which the `Custom::*` case above never
   * asserts: it checks only that the skipped resource is not NAMED, and
   * `no drift detected` stays true whether the counter says 2 or 3.
   *
   * The property is issue #323's other half -- a `Custom::*` resource is not
   * "checked", because no read happens for it at all, so counting it would
   * make the headline number claim coverage cdkd never had. Three resources on
   * record, two of them read: the number a user reads off this line must be
   * `2`, and it is the only place in the report where the difference is
   * visible.
   *
   * Asserted as the exact rendered fragment rather than as a `not.toContain`,
   * so it fails for the right reason: a report that stopped printing the count
   * entirely would satisfy "does not say 3" while saying nothing at all.
   */
  it('counts only resources it actually read: a skipped `Custom::*` is not "checked" (issue #323)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        // Read, and matching -> `clean`, so both are `checked`.
        Bucket1: makeResource({
          physicalId: 'b1',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b1' },
        }),
        Bucket2: makeResource({
          physicalId: 'b2',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b2' },
        }),
        // Never read at all -> `skipped`, and the whole point of this case.
        AutoDelete: makeResource({
          physicalId: 'cr',
          resourceType: 'Custom::S3AutoDeleteObjects',
          properties: { ServiceToken: 'arn:aws:lambda:...:fn' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (physicalId: string) => ({ BucketName: physicalId }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    // THE ASSERTION: `2`, from a stack of three resources. The exact rendered
    // fragment rather than the absence of `3`, which a report that stopped
    // printing the count at all would also satisfy.
    // go-to-k/cdkd#6696: the line also says the custom resource was LEFT OUT,
    // so the ✓ never claims to cover it (#323 still keeps it off the listing).
    expect(output).toContain(
      '✓ TestStack (us-east-1): no drift detected (2 resources checked, 0 unsupported) — ' +
        'excludes 1 custom resource, which cdkd does not drift-check\n'
    );
    expect(output).not.toContain('3 resources checked');
    // Secondary only -- a resource silently DROPPED before the report would
    // satisfy this too, so on its own it cannot state the premise. It adds
    // just that the skipped resource is not rendered in the report body.
    expect(output).not.toContain('AutoDelete');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('states the premise positively: the uncounted resource is on record as skipped', async () => {
    // The positive half of the test above. `2 resources checked` is consistent
    // both with "the third was skipped" (correct) and with "the third never
    // reached the report at all" (a real defect that would look identical), so
    // the exclusion is only meaningful alongside evidence the resource WAS
    // seen and deliberately classified.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({ physicalId: 'b1', resourceType: 'AWS::S3::Bucket' }),
        AutoDelete: makeResource({
          physicalId: 'cr',
          resourceType: 'Custom::S3AutoDeleteObjects',
          properties: { ServiceToken: 'arn:aws:lambda:...:fn' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async (physicalId: string) => ({ BucketName: physicalId }),
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      clean: Array<{ logicalId: string }>;
      skipped: Array<{ logicalId: string; type: string }>;
    }>;
    // Named in `skipped[]`, with its type -- so it was on record and reached
    // the classifier, rather than being dropped somewhere upstream.
    expect(payload[0]?.skipped).toEqual([
      { logicalId: 'AutoDelete', type: 'Custom::S3AutoDeleteObjects' },
    ]);
    // ...and it is NOT also in `clean`, which is what would let it be counted.
    expect(payload[0]?.clean?.map((c) => c.logicalId)).toEqual(['Bucket1']);
  });

  it('reports providers without readCurrentState as drift unknown', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        SomeRes: makeResource({
          resourceType: 'AWS::Lambda::Function',
          properties: { MemorySize: 128 },
        }),
      })
    );
    // Provider exists but does not implement readCurrentState yet (PR D
    // adds SDK-side support).
    mockRegistryGetProvider.mockReturnValue({});

    const { output, error } = await runDrift(['TestStack']);

    // The non-zero exit reached the mocked `process.exit`, nothing else threw.
    expect((error as Error | undefined)?.message).toBe('__exit__');
    expect(output).toContain('? SomeRes (AWS::Lambda::Function)');
    expect(output).toContain('drift unknown');
    // The EXACT rendered fragment, not just the `1 unsupported` half. Issue
    // #2135 moved `inspected` from `outcomes.length - skippedCount` to a
    // count accumulated inside the exhaustive pass, which turned the
    // `unsupported` contribution into its own branch; asserting only
    // `'1 unsupported'` left that branch unfenced (deleting its increment
    // kept every test in this directory green).
    //
    // Issue #2141: the count is now `0`, and this is the assertion that
    // fences it. Nothing was READ for `SomeRes`, so `1 resource checked`
    // claimed a comparison that never happened. Restoring the increment
    // renders `1 resource checked` and fails here.
    //
    // The route to `unsupported` here is the mocked registry returning a
    // provider with no `readCurrentState` AND this suite's Cloud Control
    // double resolving `undefined`. Since issue
    // [#2151](https://github.com/go-to-k/cdkd/issues/2151) the live fallback's
    // OTHER spelling -- a thrown `UnsupportedActionException` -- reaches the
    // same outcome through `isNoReadHandlerError`, which is what makes the two
    // spellings indistinguishable downstream. This test still drives the
    // `undefined` route; the throw route is fenced in
    // `drift-per-resource-failure.test.ts`.
    //
    // Issue [#2154](https://github.com/go-to-k/cdkd/issues/2154): the glyph is
    // now `⚠`, not `✓`. Nothing in this stack was compared, so the reassuring
    // glyph over `0 resources checked` was a green check for a stack cdkd never
    // looked at. Both halves stay in the one fragment on purpose: `0 of 1`
    // alone is also what a report that DROPPED the resource would print, and
    // `1 unsupported` is what says it was seen and classified.
    expect(output).toContain(
      '⚠ TestStack (us-east-1): no drift detected, but NOTHING was compared — 0 of 1 resource checked (1 unsupported, 0 skipped)'
    );
    // ...and the OLD rendering is gone, asserted explicitly. Without this the
    // test passes on any output CONTAINING the new line, including one that
    // printed both.
    expect(output).not.toContain('✓ TestStack');
    // Drift unknown is not drift (never 1), but since go-to-k/cdkd#6696 it is
    // an incomplete comparison, so the run exits 2.
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('--json emits a structured per-stack report', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
        Other: makeResource({
          resourceType: 'AWS::Lambda::Function',
          properties: { MemorySize: 128 },
        }),
      })
    );
    mockRegistryGetProvider.mockImplementation((resourceType: string) => {
      if (resourceType === 'AWS::S3::Bucket') {
        return {
          readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
        };
      }
      return {};
    });

    const { output } = await runDrift(['TestStack', '--json']);

    const payload = JSON.parse(output) as Array<{
      stack: string;
      region: string;
      drifted: Array<{
        logicalId: string;
        type: string;
        changes: unknown[];
        referencesUnresolved: boolean;
      }>;
      clean: Array<{ logicalId: string; referencesUnresolved: boolean }>;
      notSupported: Array<{ logicalId: string }>;
      notCompared: Array<{ logicalId: string; type: string }>;
    }>;
    expect(payload).toHaveLength(1);
    expect(payload[0]?.stack).toBe('TestStack');
    expect(payload[0]?.region).toBe('us-east-1');
    expect(payload[0]?.drifted).toEqual([
      {
        logicalId: 'Bucket1',
        type: 'AWS::S3::Bucket',
        changes: [
          {
            path: 'VersioningConfiguration.Status',
            stateValue: 'Enabled',
            awsValue: 'Suspended',
          },
        ],
        // Issue #2108: every drifted / clean entry says whether the comparison
        // was COMPLETE. This resource has no dynamic reference at all, so it
        // was, and the roll-up below is empty.
        referencesUnresolved: false,
      },
    ]);
    expect(payload[0]?.notSupported.map((n) => n.logicalId)).toEqual(['Other']);
    expect(payload[0]?.notCompared).toEqual([]);
  });

  it('auto-selects the only stack in state when no name is given (mirrors deploy/destroy)', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { output, error } = await runDrift([]);
    expect(error).toBeUndefined();
    expect(output).toContain('TestStack');
    expect(output).toContain('no drift detected');
  });

  it('rejects with a multi-stack listing when no name is given and state has more than one stack', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'us-east-1' },
    ]);

    await runDrift([]);
    const messages = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toMatch(/Multiple stacks found in state/);
    expect(messages).toMatch(/StackA/);
    expect(messages).toMatch(/StackB/);
  });

  it('rejects with a clear error when state is empty and no name is given', async () => {
    mockListStacks.mockResolvedValueOnce([]);

    await runDrift([]);
    const messages = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toMatch(/No stacks found in state bucket/);
  });

  it('rejects with a clear error when the named stack has no state', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'OtherStack', region: 'us-east-1' },
    ]);

    await runDrift(['TestStack']);
    const messages = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toMatch(/No state found for stack 'TestStack'/);
  });

  it('rejects --accept and --revert together at parse time', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    await runDrift(['TestStack', '--accept', '--revert', '--yes']);
    const messages = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(messages).toMatch(/--accept and --revert are mutually exclusive/);
    // saveState / provider.update never run when the flags collide.
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  describe('pre-v10 baseline gap warning (issue #3011)', () => {
    // The marker can only exist on a record a v10-or-later binary wrote, so the
    // #2952 gate cannot reach a stack imported by an earlier release. This warns
    // instead, on an EXACT condition rather than a guess about which stacks were
    // imported.
    const logger = () => {
      const warn = vi.fn();
      return {
        spy: warn,
        logger: { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(), setLevel: vi.fn() },
      };
    };
    const stateAt = (version: number, observed?: Record<string, unknown>) =>
      ({
        version,
        stackName: 'LegacyStack',
        region: 'us-east-1',
        resources: {
          NoBaseline: {
            physicalId: 'p1',
            resourceType: 'AWS::SQS::Queue',
            properties: { Password: 'dev-placeholder' },
            ...(observed && { observedProperties: observed }),
          },
        },
        outputs: {},
        lastModified: 0,
      }) as unknown as Parameters<typeof warnIfPreV10BaselineGap>[0];

    // The resource was COMPARED — which is what makes it able to carry the
    // disclosure. `skipped` / `unsupported` outcomes are the control below.
    const comparedOutcomes = [
      { kind: 'clean', logicalId: 'NoBaseline', resourceType: 'AWS::SQS::Queue' },
    ] as unknown as Parameters<typeof warnIfPreV10BaselineGap>[1];

    it('warns for a PRE-v10 stack with a resource lacking a baseline', () => {
      const { spy, logger: l } = logger();
      warnIfPreV10BaselineGap(stateAt(9), comparedOutcomes, l as never);
      // TWO lines: the finding, then the note that any state write silences it.
      expect(spy).toHaveBeenCalledTimes(2);
      const said = String(spy.mock.calls[0]![0]);
      // Names the stack, the count, and the remedy — a warning a user cannot
      // act on is noise, and this one competes with real drift output.
      expect(said).toContain('LegacyStack');
      expect(said).toContain('1 of its compared resource(s)');
      // Names the resource — "deploy a change to those resources" naming none
      // is not a remedy anyone can act on.
      expect(said).toContain('NoBaseline');
      // ...and the region, which is what tells two same-named stacks apart
      // under `--all`.
      expect(said).toContain('us-east-1');
      expect(said).toMatch(/re-run 'cdkd import'/i);
    });

    it('says that ANY state write silences it without fixing the record', () => {
      // The blocker a review round found. The first wording claimed the warning
      // "stops after the stack's next deploy", which reads as "the remedy took
      // effect" and is FALSE: `saveState` stamps the current schema version
      // unconditionally, so `--accept` / `--revert` in this very run, or a
      // NO_CHANGE deploy, silence this line while the untrustworthy properties
      // survive — and on the deploy path the baseline auto-refresh then refills
      // them FROM those properties, so the thing that silences the warning is
      // the disclosure itself.
      const { spy, logger: l } = logger();
      warnIfPreV10BaselineGap(stateAt(9), comparedOutcomes, l as never);
      const note = String(spy.mock.calls[1]![0]);
      expect(note).toMatch(/SILENCES this warning without fixing/i);
      expect(note).toMatch(/--accept/);
      // A deploy rebuilds the record by binding the parameter Default the
      // import bound, so it repairs nothing a parameter decides (issue #3465):
      // the deploy half of the remedy is qualified, the re-import half is not.
      expect(note).toContain('and the deploy only when that resource reads no template parameter');
      // And it must NOT repeat the retired claim.
      const all = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(all).not.toMatch(/stops after the stack's next deploy/i);
    });

    it('surfaces the advisory in the --json payload, which is where CI can see it', async () => {
      // The warning goes to STDERR; the payload goes to STDOUT. A consumer that
      // captures only stdout — the CI-in-a-pipeline shape, and the one most
      // exposed to the disclosure this advises about — would otherwise never
      // see it. Driven END-TO-END rather than off the helper, because the
      // property under test is that the two halves are WIRED.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'LegacyStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce({
        state: {
          version: 9,
          stackName: 'LegacyStack',
          region: 'us-east-1',
          resources: {
            NoBaseline: {
              physicalId: 'p1',
              resourceType: 'AWS::SQS::Queue',
              properties: { Password: 'dev-placeholder' },
            },
          },
          outputs: {},
          lastModified: 0,
        },
        etag: 'e1',
      });
      mockRegistryGetProvider.mockImplementation(() => ({
        readCurrentState: async () => ({ Password: 'dev-placeholder' }),
      }));

      const { output } = await runDrift(['LegacyStack', '--json']);
      const payload = JSON.parse(output) as Array<{ warnings?: string[] }>;

      expect(payload[0]?.warnings?.length).toBe(2);
      expect(payload[0]!.warnings!.join('\n')).toContain('predates');
      // Non-sensitive by construction: ids and counts, never a property value.
      expect(payload[0]!.warnings!.join('\n')).toContain('NoBaseline');
    });

    it('ignores resources drift never COMPARED (skipped / unsupported)', () => {
      // The second conjunct made exact. `observedProperties === undefined` is
      // also true of a Custom Resource and of a type no provider reads back —
      // neither is ever compared, so neither can surface a live value, and
      // counting them would fire this line forever on stacks it has nothing to
      // say about.
      const { spy, logger: l } = logger();
      const notCompared = [
        { kind: 'skipped', logicalId: 'NoBaseline', resourceType: 'Custom::Thing' },
      ] as unknown as Parameters<typeof warnIfPreV10BaselineGap>[1];
      warnIfPreV10BaselineGap(stateAt(9), notCompared, l as never);
      expect(spy).not.toHaveBeenCalled();
    });

    it('does NOT warn for a v10 stack, whatever its baselines look like', () => {
      // The discriminator. A v10 record that omits the marker is a record
      // nothing refused — warning there would be false, and would fire on the
      // ordinary "provider has no readCurrentState" population forever.
      const { spy, logger: l } = logger();
      warnIfPreV10BaselineGap(stateAt(10), comparedOutcomes, l as never);
      expect(spy).not.toHaveBeenCalled();
    });

    it('does NOT warn for a pre-v10 stack whose resources all HAVE a baseline', () => {
      // The second conjunct. With a baseline everywhere, drift never falls back
      // to `properties`, so the disclosure this warns about cannot happen and
      // the line would be pure noise.
      const { spy, logger: l } = logger();
      warnIfPreV10BaselineGap(stateAt(9, { Password: 'live' }), comparedOutcomes, l as never);
      expect(spy).not.toHaveBeenCalled();
    });

    it('treats a version-less legacy record as older than v10', () => {
      // A record with no `version` predates every field, so `?? 1` must read as
      // legacy rather than as "no opinion" — defaulting it to current would
      // silence the warning for the oldest records of all.
      const { spy, logger: l } = logger();
      const legacy = stateAt(9) as unknown as Record<string, unknown>;
      delete legacy['version'];
      warnIfPreV10BaselineGap(legacy as never, comparedOutcomes, l as never);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('detection gates an import-REFUSED record (issue #2952)', () => {
    it('reports it notCompared and prints the live secret NOWHERE', async () => {
      // THE DISCLOSURE. A refused record spells no `{{resolve:` anywhere, so
      // `secretPaths` (filled by resolution) and its offline fallback (which
      // scans for where the tokens simply ARE) are BOTH empty — nothing marks
      // the path secret-bearing, `redactDriftChanges` has no needle and no
      // position to mask, and the live decrypted value was rendered as the AWS
      // side of an ordinary-looking drift row.
      //
      // The SIBLING is mandatory: every assertion here is an absence, and
      // absence is equally satisfied by a run that compared nothing at all.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Refused: makeResource({
            physicalId: 'refused',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
            observedBaselineRefused: true,
          }),
          Sibling: makeResource({
            physicalId: 'sibling',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const readMock = vi.fn(async (physicalId: string) =>
        physicalId === 'refused'
          ? { QueueName: 'q', Password: REFUSED_PLAINTEXT }
          : { VersioningConfiguration: { Status: 'Suspended' } }
      );
      mockRegistryGetProvider.mockImplementation(() => ({ readCurrentState: readMock }));

      const { output } = await runDrift(['TestStack', '--json']);

      // Not even READ: the gate sits before the provider lookup, so the
      // plaintext is never pulled into the process for a resource we have
      // already decided not to compare.
      expect(readMock.mock.calls.map((c) => c[0])).toEqual(['sibling']);

      const payload = JSON.parse(output) as Array<{
        drifted: Array<{ logicalId: string }>;
        notCompared: Array<{ logicalId: string; cause: string; referencesUnresolved: boolean }>;
      }>;
      const stack = payload[0]!;

      // notCompared, NOT drifted and NOT clean. A silent `clean` would be the
      // "report a resource cdkd never compared as a pass" failure the cause
      // enumeration exists to prevent.
      expect(stack.drifted.map((d) => d.logicalId)).toEqual(['Sibling']);
      const refused = stack.notCompared.find((n) => n.logicalId === 'Refused');
      expect(refused?.cause).toBe('baselineRefused');
      // No reference is unresolved — the record spells none, which is exactly
      // why nothing masked its readback.
      expect(refused?.referencesUnresolved).toBe(false);

      // THE POINT: the live secret reached no surface at all.
      const everything =
        output +
        [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0])).join('\n');
      expect(everything).not.toContain(REFUSED_PLAINTEXT);
    });

    it('exits 2 and names the right cause when a refused record is the ONLY finding', async () => {
      // Two claims nothing else pins.
      //
      // (1) THE EXIT CODE. `outcomeExitSignal` routes a new cause to the
      // non-zero side by DEFAULT (its switch excludes `unresolvedToken` rather
      // than listing the others), so without a case asserting it, the class this
      // change relies on is inherited rather than chosen. A refusal is
      // CLEARABLE — deploy a change to the resource — which is what exit 2
      // means, so CI gating on "everything was actually compared" must fail.
      //
      // (2) THE HEADING. With `baselineRefused` folded into the not-compared-AT-ALL
      // bucket, a stack containing ONLY that cause used to print
      // `(the read or comparison failed)` — false, since nothing was read and
      // nothing failed. The refused record is the only outcome here, so the
      // heading has nowhere to borrow a true cause from.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Refused: makeResource({
            physicalId: 'refused',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
            observedBaselineRefused: true,
          }),
        })
      );
      mockRegistryGetProvider.mockImplementation(() => ({
        readCurrentState: async () => ({ QueueName: 'q', Password: REFUSED_PLAINTEXT }),
      }));

      const { error, output } = await runDrift(['TestStack']);

      expect((error as Error).message).toBe('__exit__');
      expect(exitSpy).toHaveBeenCalledWith(2);

      expect(output).toContain('not compared AT ALL');
      expect(output).toContain('a `cdkd import` run refused to capture their observed baseline');
      // The wrong cause must NOT be borrowed for a population that has none.
      expect(output).not.toContain('the read or comparison failed');
      expect(output).not.toContain(REFUSED_PLAINTEXT);
    });

    it('names each refused record its own remedy on its report row (issue #3465)', async () => {
      // "deploy a change" is false for an unverifiable-parameter refusal, which
      // survives every in-place UPDATE, and only conditionally true for a
      // reason-less one; the cause is one value for all three, so the remedy
      // has to be read from each row's own record.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          ParamRefused: makeResource({
            physicalId: 'p',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'p' },
            observedBaselineRefused: true,
            observedBaselineRefusalReason: 'unverifiable-parameter',
          }),
          ReasonlessRefused: makeResource({
            physicalId: 'r',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'r' },
            observedBaselineRefused: true,
          }),
          IncompleteRefused: makeResource({
            physicalId: 'i',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'i' },
            observedBaselineRefused: true,
            observedBaselineRefusalReason: 'incomplete-resolution',
          }),
        })
      );
      mockRegistryGetProvider.mockImplementation(() => ({
        readCurrentState: async () => ({}),
      }));

      const { output } = await runDrift(['TestStack']);
      const rowOf = (id: string): string => {
        const rows = output.split('\n').filter((l) => l.startsWith(`    ! ${id} (`));
        expect(rows).toHaveLength(1);
        return rows[0]!;
      };

      const param = rowOf('ParamRefused');
      expect(param).toContain('Deploying a change does NOT clear this refusal');
      expect(param).not.toContain('deploy a change to this resource to restore one');

      const reasonless = rowOf('ReasonlessRefused');
      expect(reasonless).toContain('unless the resource reads a template parameter');
      expect(reasonless).not.toContain('deploy a change to this resource to restore one');

      const incomplete = rowOf('IncompleteRefused');
      expect(incomplete).toContain(
        'untrustworthy (deploy a change to this resource to restore one)'
      );
      expect(incomplete).not.toContain('template parameter');
    });
  });

  describe('--accept (state ← AWS)', () => {
    // Issue #2161: `acquireLock` reports contention by RESOLVING false (not
    // throwing). `--accept` / `--revert` must refuse rather than mutate state /
    // push to AWS under the foreign lock and then release it. Fences the
    // `!acquired` check — reverting it would let this proceed.
    it.each([['--accept'], ['--revert']] as const)(
      '%s refuses when the lock is held (acquireLock resolves false)',
      async (mode) => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'b',
              resourceType: 'AWS::S3::Bucket',
              properties: { VersioningConfiguration: { Status: 'Enabled' } },
            }),
          })
        );
        const updateMock = vi.fn();
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
          update: updateMock,
        });
        mockAcquireLock.mockResolvedValue(false);

        const { error } = await runDrift(['TestStack', mode, '--yes']);

        // The LOCK error surfaced (not some other abort), and nothing ran under
        // the foreign lock — state was not written / released, and (the
        // load-bearing part for `--revert`) the provider's live-AWS `update`
        // never fired.
        expect(error).toBeDefined();
        expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toMatch(/Could not acquire lock/);
        expect(updateMock).not.toHaveBeenCalled();
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockReleaseLock).not.toHaveBeenCalled();
      }
    );

    it('writes the AWS-current values into state', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: {
              BucketName: 'b',
              VersioningConfiguration: { Status: 'Enabled' },
            },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'b',
          VersioningConfiguration: { Status: 'Suspended' },
        }),
      });

      const { error } = await runDrift(['TestStack', '--accept', '--yes']);
      expect(error).toBeUndefined();

      expect(mockAcquireLock).toHaveBeenCalledWith(
        'TestStack',
        'us-east-1',
        expect.any(String),
        'drift-accept'
      );
      expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', 'us-east-1');

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [stackName, region, savedState, opts] = mockSaveState.mock.calls[0]!;
      expect(stackName).toBe('TestStack');
      expect(region).toBe('us-east-1');
      expect(opts?.expectedEtag).toBe('"etag-1"');
      // go-to-k/cdkd#6125: a record with no baseline gets one, captured from
      // the readback; the `properties` themselves (the next deploy's previous
      // side) stay as the template left them.
      expect(savedState.resources['Bucket1']!.observedProperties).toEqual({
        BucketName: 'b',
        VersioningConfiguration: { Status: 'Suspended' },
      });
      expect(savedState.resources['Bucket1']!.properties).toEqual({
        BucketName: 'b',
        VersioningConfiguration: { Status: 'Enabled' },
      });
    });

    it('an accepted out-of-band list entry on a record with no baseline is not a removal for the next deploy (go-to-k/cdkd#6125)', async () => {
      // The issue's shape: a volume attached outside cdkd, then accepted. Had
      // the readback landed in `properties` (the next deploy's previous side),
      // the template's shorter list would read as removing that volume, and
      // the RDS provider derives `SetForDelete: true` from exactly that.
      const templated = {
        DBInstanceClass: 'db.t3.micro',
        AdditionalStorageVolumes: [{ VolumeName: 'rdsdbdata2', AllocatedStorage: '100' }],
      };
      const outOfBand = { VolumeName: 'rdsdbdata3', AllocatedStorage: '200' };
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Db: makeResource({
            physicalId: 'db-1',
            resourceType: 'AWS::RDS::DBInstance',
            properties: templated,
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          ...templated,
          AdditionalStorageVolumes: [...templated.AdditionalStorageVolumes, outOfBand],
        }),
      });

      const { error } = await runDrift(['TestStack', '--accept', '--yes']);
      expect(error).toBeUndefined();

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const savedState = mockSaveState.mock.calls[0]![2] as StackState;
      const db = savedState.resources['Db']!;
      // Accepted: the drift baseline now records the volume...
      expect(db.observedProperties!['AdditionalStorageVolumes']).toEqual([
        ...templated.AdditionalStorageVolumes,
        outOfBand,
      ]);
      // ...and the template intent is what it was.
      expect(db.properties).toEqual(templated);
      // The next deploy of the same template sees nothing to change, so no
      // provider update runs and nothing derives a delete for the volume.
      const changes = await new DiffCalculator().calculateDiff(savedState, {
        Resources: { Db: { Type: 'AWS::RDS::DBInstance', Properties: templated } },
      });
      expect(changes.get('Db')?.changeType).toBe('NO_CHANGE');
    });

    it('the baseline an accept captures for a record with none is a full readback: the next drift is clean and --revert keeps untemplated keys (go-to-k/cdkd#6125)', async () => {
      // A present baseline switches drift to the union walk (baseline keys
      // plus AWS keys in every nested object) and `--revert` off its
      // untemplated-path preservation. A TEMPLATE-shaped baseline would make
      // the AWS-defaulted `LoggingConfig.LogGroup` drift on the next run, and
      // let a revert strip it.
      const logging = { LogFormat: 'Text', LogGroup: '/aws/lambda/fn' };
      let liveDescription = 'edited';
      const update = vi.fn(async () => ({ physicalId: 'fn', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          FunctionName: 'fn',
          Description: liveDescription,
          LoggingConfig: logging,
        }),
        update,
      });
      mockListStacks.mockResolvedValue([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Fn: makeResource({
            physicalId: 'fn',
            resourceType: 'AWS::Lambda::Function',
            properties: {
              FunctionName: 'fn',
              Description: 'deployed',
              LoggingConfig: { LogFormat: 'Text' },
            },
          }),
        })
      );

      expect((await runDrift(['TestStack', '--accept', '--yes'])).error).toBeUndefined();
      const accepted = mockSaveState.mock.calls[0]![2] as StackState;
      expect(accepted.resources['Fn']!.observedProperties).toEqual({
        FunctionName: 'fn',
        Description: 'edited',
        LoggingConfig: logging,
      });

      mockGetState.mockResolvedValueOnce({ state: accepted, etag: '"etag-2"' });
      const { output } = await runDrift(['TestStack', '--json']);
      const payload = JSON.parse(output) as Array<{
        drifted: Array<{ logicalId: string }>;
        clean: Array<{ logicalId: string }>;
      }>;
      expect(payload[0]!.drifted).toEqual([]);
      expect(payload[0]!.clean.map((c) => c.logicalId)).toEqual(['Fn']);

      liveDescription = 'edited again';
      mockGetState.mockResolvedValueOnce({ state: accepted, etag: '"etag-3"' });
      await runDrift(['TestStack', '--revert', '--yes']);
      expect(update).toHaveBeenCalledTimes(1);
      const sent = (update.mock.calls[0] as unknown[]).find(
        (arg): arg is Record<string, unknown> =>
          typeof arg === 'object' && arg !== null && 'Description' in arg
      );
      expect(sent).toMatchObject({ Description: 'edited', LoggingConfig: logging });
    });

    it('DROPS the skipped-outputs record it was handed (issue #2740)', async () => {
      // The flat rule `cdkd import` and `cdkd state refresh-observed` follow:
      // every writer that rebuilds state outside a deploy drops the record,
      // whichever map it writes (go-to-k/cdkd#6125 moved this one to
      // `observedProperties` only).
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      const handed = makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b', VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      handed.state.skippedOutputs = { Broken: 'digest-recorded-by-the-last-deploy' };
      mockGetState.mockResolvedValueOnce(handed);
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          BucketName: 'b',
          VersioningConfiguration: { Status: 'Suspended' },
        }),
      });

      const { error } = await runDrift(['TestStack', '--accept', '--yes']);
      expect(error).toBeUndefined();

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      // The accepted VALUE lands, so the save itself is the one under test...
      expect(savedState.resources['Bucket1']!.observedProperties).toEqual({
        BucketName: 'b',
        VersioningConfiguration: { Status: 'Suspended' },
      });
      // ...and the record is gone, not merely emptied.
      expect('skippedOutputs' in savedState).toBe(false);
    });

    it('--accept with --dry-run does NOT call saveState or acquire a lock', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
      });

      const { output, error } = await runDrift(['TestStack', '--accept', '--dry-run', '--yes']);

      expect(error).toBeUndefined();
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(output).toContain('Plan (--accept)');
      expect(output).toContain('VersioningConfiguration.Status: Enabled → Suspended');
    });

    it('--accept on a clean stack is a no-op', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'b' }),
      });

      const { error } = await runDrift(['TestStack', '--accept', '--yes']);

      expect(error).toBeUndefined();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it('handles nested dotted paths when accepting', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: {
              PublicAccessBlockConfiguration: {
                BlockPublicAcls: true,
                BlockPublicPolicy: true,
              },
            },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            BlockPublicPolicy: false,
          },
        }),
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      const [, , savedState] = mockSaveState.mock.calls[0]!;
      expect(savedState.resources['Bucket1']!.observedProperties).toEqual({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: false,
        },
      });
    });

    it('leaves an import-REFUSED record ENTIRELY untouched, while accepting its sibling (issue #2944)', async () => {
      // A marked record has NO `observedProperties`, so `--accept` would
      // capture a baseline and position its redaction against `properties`,
      // which after an import refusal hold the wrong-branch literal; a literal
      // source leaf against a string readback pairs as ordinary drift, so
      // nothing refuses and the decrypted value lands in `state.json`.
      //
      // THE SIBLING IS MANDATORY. Every assertion below is an absence, and
      // absence is satisfied by a run that accepted nothing at all — a clean
      // stack, an aborted command, a lock refusal. `Sibling` drifts and IS
      // accepted in the same save, so the run demonstrably reached the loop.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      const refusedProperties = { QueueName: 'q', Password: WRONG_BRANCH_LITERAL };
      mockGetState.mockResolvedValueOnce(
        makeState({
          Refused: makeResource({
            physicalId: 'refused',
            resourceType: 'AWS::SQS::Queue',
            properties: refusedProperties,
            observedBaselineRefused: true,
          }),
          Sibling: makeResource({
            physicalId: 'sibling',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      mockRegistryGetProvider.mockImplementation((resourceType: string) =>
        resourceType === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => ({ QueueName: 'q', Password: REFUSED_PLAINTEXT }) }
          : {
              readCurrentState: async () => ({
                VersioningConfiguration: { Status: 'Suspended' },
              }),
            }
      );

      const { error, output } = await runDrift(['TestStack', '--accept', '--yes']);
      expect(error).toBeUndefined();

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      // BYTE-IDENTICAL to what the record held: not partially accepted, not
      // re-redacted, not reshaped.
      expect(savedState.resources['Refused']!.properties).toEqual(refusedProperties);
      // No baseline was invented for it either — the other arm of the same `if`.
      expect(savedState.resources['Refused']!.observedProperties).toBeUndefined();
      // The marker STANDS: `--accept` holds no template, so it cannot discharge
      // the refusal, only honour it.
      expect(savedState.resources['Refused']!.observedBaselineRefused).toBe(true);
      // THE CONTROL: the sibling's drift really was accepted in this same save.
      expect(savedState.resources['Sibling']!.observedProperties).toEqual({
        VersioningConfiguration: { Status: 'Suspended' },
      });
      // The readback value reached the persisted blob by NO route — not
      // `properties`, not a baseline, not an attribute bag.
      expect(JSON.stringify(savedState)).not.toContain(REFUSED_PLAINTEXT);
      // The user is told which resource was not compared. Since issue #2952
      // DETECTION gates a marked record — it is reported `notCompared`, never
      // `drifted` — so it no longer reaches the accept loop's own refusal at
      // all. That refusal remains as a second layer; what this case pins is the
      // END-TO-END contract, which holds whichever layer enforces it: the
      // record is untouched, its readback is nowhere, and the user is told.
      const said = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(said + output).toContain('Refused');
    });

    it('--accept --dry-run PLANS the refusal instead of promising the write', async () => {
      // A `--dry-run` that promises a write the real run refuses is worse than
      // either behaviour alone — the property issue #1914 established for the
      // per-PATH refusals, applied to the per-RESOURCE one (issue #2944). The
      // plan loop is SEPARATE code from `runAccept`, so it can silently
      // disagree with it; before this it printed `old -> new` rows for a
      // resource the run then declined.
      //
      // The sibling is the control: its paths must still be planned, or
      // "no `old -> new` row for Refused" is satisfied by a plan that printed
      // nothing at all.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Refused: makeResource({
            physicalId: 'refused',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
            observedBaselineRefused: true,
          }),
          Sibling: makeResource({
            physicalId: 'sibling',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      mockRegistryGetProvider.mockImplementation((resourceType: string) =>
        resourceType === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => ({ QueueName: 'q', Password: REFUSED_PLAINTEXT }) }
          : {
              readCurrentState: async () => ({
                VersioningConfiguration: { Status: 'Suspended' },
              }),
            }
      );

      const { output } = await runDrift(['TestStack', '--accept', '--dry-run', '--yes']);

      // Scoped to the PLAN block. The DETECTION report above it still prints
      // the readback for a refused resource — that is issue #2952, a read-side
      // residual this change deliberately does not close, and asserting over
      // the whole output would make this case fail for that reason instead of
      // for the one it is about.
      const plan = output.slice(output.indexOf('Plan (--accept):'));
      expect(plan).not.toBe('');

      // Since issue #2952 the marked resource never becomes `drifted`, so it is
      // absent from the plan entirely rather than listed as SKIPPED — a
      // stronger outcome than the one this case originally pinned, and the same
      // end-to-end promise: the plan does not offer a write the run declines.
      expect(plan).not.toContain('Refused');
      // THE CONTROL: the sibling's change really was planned in the same run,
      // so "no row for Refused" is not satisfied by a plan that printed nothing.
      expect(plan).toContain('Suspended');
      // And the readback never reaches the plan.
      expect(plan).not.toContain(REFUSED_PLAINTEXT);
    });
  });

  describe('--revert (AWS ← state)', () => {
    it('calls provider.update with stateProps as new and AWS-current as previous', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'phys-b',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const updateMock = vi.fn<
        (
          logicalId: string,
          physicalId: string,
          resourceType: string,
          newProperties: Record<string, unknown>,
          previousProperties: Record<string, unknown>
        ) => Promise<{ physicalId: string; wasReplaced: boolean }>
      >(async () => ({ physicalId: 'phys-b', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
        update: updateMock,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(error).toBeUndefined();
      expect(updateMock).toHaveBeenCalledTimes(1);
      const [logicalId, physicalId, resourceType, newProps, previousProps] =
        updateMock.mock.calls[0]!;
      expect(logicalId).toBe('Bucket1');
      expect(physicalId).toBe('phys-b');
      expect(resourceType).toBe('AWS::S3::Bucket');
      expect(newProps).toEqual({ VersioningConfiguration: { Status: 'Enabled' } });
      expect(previousProps).toEqual({ VersioningConfiguration: { Status: 'Suspended' } });

      // State is NOT updated by --revert when the provider delivered exactly
      // what it was handed (issue #1644 added the one exception: a provider
      // that answers with `effectiveProperties`).
      expect(mockSaveState).not.toHaveBeenCalled();

      expect(mockAcquireLock).toHaveBeenCalledWith(
        'TestStack',
        'us-east-1',
        expect.any(String),
        'drift-revert'
      );
      expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', 'us-east-1');
    });

    // Issue #1819: the revert landed, but the provider left something behind
    // (since go-to-k/cdkd#6638 an in-place partial: a revert never replaces). The revert still SUCCEEDS --
    // the resource is at the desired state -- so this annotates the line rather
    // than failing it. Without a test the whole arm was deletable.
    it('--revert annotates the succeeded line when the provider reports a partial', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Cert1: makeResource({
            physicalId: 'arn:aws:acm:us-east-1:0:certificate/new',
            resourceType: 'AWS::CertificateManager::Certificate',
            properties: { ValidationMethod: 'DNS' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ ValidationMethod: 'EMAIL' }),
        update: vi.fn(async () => ({
          physicalId: 'arn:aws:acm:us-east-1:0:certificate/new',
          wasReplaced: false,
          outcome: 'partial' as const,
          reason: 'old certificate arn:aws:acm:us-east-1:0:certificate/old is still in use',
        })),
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      // A partial is NOT a failure: the revert happened, so this must not
      // become the exit-2 path the failing-update test below covers.
      expect(error).toBeUndefined();
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('partial (');
      expect(warned).toContain('is still in use');
    });

    it('--revert DROPS the skipped-outputs record it was handed (issue #2740)', async () => {
      // The flat rule: every writer that rebuilds state outside a deploy drops
      // the record. This save narrows `observedProperties` and can DELETE a
      // property, and even a deletion can expose an attribute of the same
      // name to `Ref` resolution — one of three per-writer safety arguments
      // that were each wrong in review, which is why the rule is flat.
      //
      // `--revert`'s state write is the NARROWING save (issue #1644): it runs
      // only when the provider reports `effectiveProperties` that differ from
      // what was asked, so this mirrors that case's shape exactly.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      const handed = makeState({
        Ingress1: makeResource({
          physicalId: 'sgr-1',
          resourceType: 'AWS::EC2::SecurityGroupIngress',
          properties: { IpProtocol: 6, FromPort: 443 },
          observedProperties: { IpProtocol: 6, FromPort: 443 },
        }),
      });
      handed.state.skippedOutputs = { Broken: 'digest-recorded-by-the-last-deploy' };
      mockGetState.mockResolvedValueOnce(handed);
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
        update: vi.fn(async () => ({
          physicalId: 'sgr-1',
          wasReplaced: false,
          effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
        })),
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);
      expect(error).toBeUndefined();

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const [, , savedState] = mockSaveState.mock.calls[0]!;
      // The narrowing save landed (the control from #1644's own case), so the
      // save under test is the real one.
      expect(savedState.resources['Ingress1']!.observedProperties).toEqual({
        IpProtocol: 'tcp',
        FromPort: 443,
      });
      expect('skippedOutputs' in savedState).toBe(false);
    });

    it('--revert with --dry-run does NOT call provider.update or acquire a lock', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const updateMock = vi.fn();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
        update: updateMock,
      });

      const { output, error } = await runDrift([
        'TestStack',
        '--revert',
        '--dry-run',
        '--yes',
      ]);

      expect(error).toBeUndefined();
      expect(updateMock).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(output).toContain('Plan (--revert)');
    });

    // go-to-k/cdkd#4648: the plan's `cdkd state refresh-observed` WRITES, so it
    // carries the run's account flags; a refused one is a hole explained above it.
    for (const [label, extra, line, absent] of [
      [
        'carries --profile, the bucket and the prefix',
        ['--profile', 'prod', '--state-prefix', 'team-a'],
        '--profile prod --state-bucket test-bucket --state-prefix team-a',
        undefined,
      ],
      ['holes a refused --profile, never echoing it', ['--profile', 'my profile'], "--profile '<profile>' --state-bucket test-bucket", 'my profile'],
    ] as const) {
      it(`--revert's refresh-observed line ${label} (go-to-k/cdkd#4648)`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Table1: makeResource({
              physicalId: 't',
              resourceType: 'AWS::Glue::Table',
              properties: { Parameters: { classification: 'parquet' } },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            Parameters: { classification: 'json', table_type: 'ICEBERG' },
          }),
          update: vi.fn(),
        });
        const { output, error } = await runDrift([
          'TestStack', '--revert', '--dry-run', '--yes', ...extra,
        ]);
        expect(error).toBeUndefined();
        expect(output).toContain(
          `      Populate with: cdkd state refresh-observed TestStack --stack-region us-east-1 ${line}\n`
        );
        if (absent !== undefined) {
          expect(output).not.toContain(absent);
          const reason = output.indexOf("The '--profile' value this run was given is not a plain identifier");
          expect(reason).toBeGreaterThan(-1);
          expect(reason).toBeLessThan(output.indexOf('Populate with:'));
        } else {
          expect(output).not.toContain('value this run was given');
        }
      });
    }

    it('--revert REPORTS the AWS-authored values it leaves untouched when state has no observedProperties (issue #1478 / #1626)', async () => {
      // End-to-end wiring, not just the pure helper: the warning has to reach
      // the PLAN, which is what the user sees before confirming and what
      // --dry-run prints.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Table1: makeResource({
            physicalId: 't',
            resourceType: 'AWS::Glue::Table',
            // No observedProperties -> the baseline is the raw template.
            properties: { Parameters: { classification: 'parquet' } },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Parameters: {
            classification: 'json',
            table_type: 'ICEBERG',
            metadata_location: 's3://b/metadata/00000.json',
          },
        }),
        update: vi.fn(),
      });

      const { output, error } = await runDrift(['TestStack', '--revert', '--dry-run', '--yes']);

      expect(error).toBeUndefined();
      expect(output).toContain('LEAVES 2 AWS-authored values untouched');
      expect(output).toContain('Parameters.table_type');
      expect(output).toContain('Parameters.metadata_location');
      // go-to-k/cdkd#3307's `--stack-region` requirement for this site, closed
      // through go-to-k/cdkd#3436's fold-in: the command carries BOTH the name
      // and the region, on a labelled line of its own, gated by
      // `isPasteableIdent` in conjunction with the command gate. `for this
      // stack` named neither, which is the harm the issue states.
      expect(output).toMatch(
        /^ {6}Populate with: cdkd state refresh-observed TestStack --stack-region us-east-1 --state-bucket test-bucket$/m
      );
      expect(output).toContain('Populate observedProperties with the command below');
      // Nothing runnable left inside a prose quoted span.
      expect(output).not.toContain("Run 'cdkd state refresh-observed' for this stack");
      expect(output).not.toMatch(/'cdkd state refresh-observed[^']*'/);
    });

    it('--revert does NOT warn when state HAS observedProperties (issue #1478)', async () => {
      // The negative half, matching the shape the regression would take: with
      // an observed baseline the desired side already carries AWS-authored
      // fields, so dropping one is a legitimate revert of a real console
      // change. Warning there would fire on essentially every revert and
      // train the user to ignore it.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Table1: makeResource({
            physicalId: 't',
            resourceType: 'AWS::Glue::Table',
            properties: { Parameters: { classification: 'parquet' } },
            observedProperties: {
              Parameters: { classification: 'parquet', table_type: 'ICEBERG' },
            },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({
          Parameters: { classification: 'json', table_type: 'ICEBERG' },
        }),
        update: vi.fn(),
      });

      const { output, error } = await runDrift(['TestStack', '--revert', '--dry-run', '--yes']);

      expect(error).toBeUndefined();
      expect(output).toContain('Plan (--revert)');
      expect(output).not.toContain('AWS-authored');
    });

    it('--revert on a clean stack is a no-op', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
          }),
        })
      );
      const updateMock = vi.fn();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'b' }),
        update: updateMock,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);
      expect(error).toBeUndefined();
      expect(updateMock).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
    });

    it('--revert exits 2 (PartialFailureError) when one provider.update fails', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'phys-1',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
          Bucket2: makeResource({
            physicalId: 'phys-2',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const updateMock = vi.fn(async (logicalId: string) => {
        if (logicalId === 'Bucket1') {
          throw new Error('AccessDenied');
        }
        return { physicalId: 'phys-2', wasReplaced: false };
      });
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
        update: updateMock,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--yes']);

      // PartialFailureError → handler triggers process.exit(2) which our
      // stub turns into an "__exit__" sentinel.
      expect((error as Error).message).toBe('__exit__');
      expect(exitSpy).toHaveBeenCalledWith(2);

      // Both updates were attempted; the second succeeded.
      expect(updateMock).toHaveBeenCalledTimes(2);

      // The partial-failure remedy quotes its placeholder (M10 of the
      // go-to-k/cdkd#3613 review). `[stacks...]` is Commander's spelling and it
      // is a bracket EXPRESSION when pasted -- one character from `s t a c k .`
      // -- so in a directory holding a file named `s` bash expands it and the
      // `--revert` half then WRITES TO AWS against the wrong stack. The handler
      // prints the message before exiting, which is where it is read from.
      // `'<stacks...>'` is what `commandHole('stacks...')` prints -- angle
      // brackets, quoted -- and it is asserted as printed, not as `--help`
      // spells the arity. A first cut of this assertion wrote `'[stacks...]'`
      // from the docs sentence rather than from a run, and failed.
      const text = errorSpy.mock.calls.flat().join('\n');
      expect(text).toContain("Re-run cdkd drift '<stacks...>' to see the remaining drift");
      expect(text).toContain("cdkd drift '<stacks...>' --revert to retry");
      expect(text).not.toMatch(/cdkd drift \[stacks\.\.\.\]/);
      expect(text).not.toMatch(/cdkd drift <stacks\.\.\.>/);
    });

    it('never reaches provider.update for an import-REFUSED record (issues #2944 / #2952)', async () => {
      // The only one of the four refused-baseline writers that writes to LIVE
      // AWS. A marked record has no `observedProperties`, so `revertBaseline`
      // falls to `properties` — where the import refusal left a wrong-branch
      // literal — and the revert would push that placeholder OVER the secret
      // the deployed branch actually resolved. Issue #2855's guard cannot see
      // it: that one refuses an unresolved intrinsic OBJECT, and this is an
      // ordinary STRING.
      //
      // THE SIBLING IS MANDATORY for the negative on the call list: "update was
      // not called for Refused" is satisfied by a run in which update was
      // called for nothing at all. `Sibling` drifts and IS reverted.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Refused: makeResource({
            physicalId: 'refused',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q', Password: WRONG_BRANCH_LITERAL },
            observedBaselineRefused: true,
          }),
          Sibling: makeResource({
            physicalId: 'sibling',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const updateMock = vi.fn(async (logicalId: string, physicalId: string) => ({
        physicalId,
        wasReplaced: false,
      }));
      mockRegistryGetProvider.mockImplementation((resourceType: string) =>
        resourceType === 'AWS::SQS::Queue'
          ? {
              readCurrentState: async () => ({ QueueName: 'q', Password: REFUSED_PLAINTEXT }),
              update: updateMock,
            }
          : {
              readCurrentState: async () => ({
                VersioningConfiguration: { Status: 'Suspended' },
              }),
              update: updateMock,
            }
      );

      const { error, output } = await runDrift(['TestStack', '--revert', '--yes']);

      // THE CLAIM, read off the call list rather than off a count: the sibling
      // reached AWS and the refused record did not. That is the property this
      // case exists for, and it is the one thing that must hold however the
      // refusal is enforced.
      expect(updateMock.mock.calls.map((c) => c[0])).toEqual(['Sibling']);

      // Since issue #2952 the enforcement moved EARLIER: DETECTION reports a
      // marked record `notCompared`, so it never becomes `drifted` and never
      // reaches the revert loop's own refusal (which remains as a second
      // layer). The command therefore does not exit 2 on its account — the
      // revert itself had nothing to fail at — and the resource is reported in
      // the not-compared roll-up instead of the unresolvable tally.
      expect(error).toBeUndefined();
      expect(output + errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'Refused'
      );

      // The live plaintext reached NO surface: not the report, not the plan,
      // not an error line. This is the assertion the whole issue is about.
      const everything =
        output +
        [...errorSpy.mock.calls, ...warnSpy.mock.calls].map((c) => String(c[0])).join('\n');
      expect(everything).not.toContain(REFUSED_PLAINTEXT);
    });

    /**
     * Issue #1644: `--revert` discarded `provider.update()`'s return value, so
     * a narrowing the provider announced never reached state — the next
     * `cdkd drift` reported the same difference and `--revert` re-issued the
     * same call forever.
     */
    describe('provider-reported narrowing (issue #1644)', () => {
      it('records effectiveProperties into the observedProperties baseline the comparator reads', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
            }),
          })
        );
        const updateMock = vi.fn(async () => ({
          physicalId: 'sgr-1',
          wasReplaced: false,
          // What the provider ACTUALLY sent: the narrowed protocol.
          effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
        }));
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: updateMock,
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [stackName, region, savedState, saveOptions] = mockSaveState.mock.calls[0]!;
        expect(stackName).toBe('TestStack');
        expect(region).toBe('us-east-1');
        // Written to `observedProperties` (the comparator's baseline), and
        // ONLY the key the provider narrowed.
        expect(savedState.resources['Ingress1']!.observedProperties).toEqual({
          IpProtocol: 'tcp',
          FromPort: 443,
        });
        // The template intent is untouched — a narrowing is an AWS-side fact.
        expect(savedState.resources['Ingress1']!.properties).toEqual({
          IpProtocol: 6,
          FromPort: 443,
        });
        // Optimistic locking is honoured, same as --accept.
        expect(saveOptions?.expectedEtag).toBe('"etag-1"');
        // The write happens while the stack lock is still held.
        expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', 'us-east-1');
      });

      it('leaves `properties` alone for a VALUE narrowing when there is no observedProperties', async () => {
        // The template-only baseline case: `buildRevertNewProperties` ran in
        // `preserveUntemplated` mode, so a recorded VALUE would import
        // AWS-authored paths into the user's template intent. The loop stays
        // open for this shape by design; the sibling DROP test proves the half
        // that IS safe to record here.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: async () => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      /**
       * The bag handed to `update()` is `buildRevertNewProperties`'s output —
       * AWS-current values for every NON-drifted key. Writing it back
       * wholesale would import those AWS-authored values into state and turn
       * `--revert` into `--accept`. Only the keys the PROVIDER changed may
       * land. `FromPort` is drifted (443 in state, 8080 at AWS) and `Tags` is
       * an AWS-only addition the baseline never declared: neither may move.
       */
      it('persists ONLY the keys the provider changed, not the AWS-current bag it was handed', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
            }),
          })
        );
        const updateMock = vi.fn(
          async (
            _logicalId: string,
            _physicalId: string,
            _resourceType: string,
            newProperties: Record<string, unknown>
          ) => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            // Echo the bag back with ONLY the protocol narrowed, exactly as a
            // real provider does.
            effectiveProperties: { ...newProperties, IpProtocol: 'tcp' },
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            IpProtocol: 6,
            FromPort: 8080,
            Tags: [{ Key: 'aws:created-by', Value: 'console' }],
          }),
          update: updateMock,
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Ingress1']!.observedProperties).toEqual({
          IpProtocol: 'tcp',
          FromPort: 443,
        });
      });

      it('drops a key the provider did not deliver at all', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Route1: makeResource({
              physicalId: 'rtb-1|10.0.0.0/16',
              resourceType: 'AWS::EC2::Route',
              properties: { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
              observedProperties: { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            DestinationCidrBlock: '10.0.0.0/16',
            GatewayId: 'igw-2',
          }),
          update: async () => ({
            physicalId: 'rtb-1|10.0.0.0/16',
            wasReplaced: false,
            // The provider dropped `GatewayId` from what it sent.
            effectiveProperties: { DestinationCidrBlock: '10.0.0.0/16' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        const observed = savedState.resources['Route1']!.observedProperties!;
        expect('GatewayId' in observed).toBe(false);
        expect(observed).toEqual({ DestinationCidrBlock: '10.0.0.0/16' });
      });

      it('WITHHOLDS the revert command in that warning when the target cannot be named', async () => {
        // The withheld direction of go-to-k/cdkd#3307's site-3 remedy, on the
        // same `mayNameTarget` predicate as sites 2 and 4. It reuses the
        // state-write-failure setup below rather than inventing one, because a
        // review of an earlier revision of this lane found the first attempt at
        // covering these two prose sites never reached either of them -- it
        // drove an ordinary change and asserted on non-empty output.
        const odd = makeState({
          Ingress1: makeResource({
            physicalId: 'sgr-1',
            resourceType: 'AWS::EC2::SecurityGroupIngress',
            properties: { IpProtocol: 6, FromPort: 443 },
            observedProperties: { IpProtocol: 6, FromPort: 443 },
          }),
        });
        odd.state.stackName = 'Test:Stack';
        mockListStacks.mockResolvedValueOnce([{ stackName: 'Test:Stack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(odd);
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: async () => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
          }),
        });
        mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));

        await runDrift(['--all', '--revert', '--yes']);

        const warned = warnSpy.mock.calls.flat().join('\n');
        // POSITIVE control: the state write really failed and this really is
        // the warning, so the negatives cannot pass by the path not running.
        expect(
          warned,
          'the state-write warning did not fire -- the negatives below would be vacuous'
        ).toMatch(/could not record the value the provider actually applied: PreconditionFailed/);
        expect(warned).not.toMatch(/^Revert with: /m);
        expect(warned).not.toContain("cdkd drift '<stack>'");
        expect(warned).toContain(`re-run 'cdkd drift --revert' for this stack`);
      });

      /**
       * The state write is a SECONDARY convergence step — AWS has already been
       * reverted by the time it runs — so a failure must not abort the command.
       * Under `--all` a throw here would skip every later stack's revert, a
       * regression against the pre-#1644 behavior of never writing at all.
       */
      it('warns instead of failing the run when the state write fails', async () => {
        // The drift MUST come from a key other than IpProtocol (issue #1643):
        // `6` and `tcp` are two spellings of ONE protocol — AWS renames the
        // number on write — so `canonicalizeIpProtocols` collapses that pair
        // and it is correctly no longer drift. Using it alone here made the
        // revert never run, so `saveState` was never reached. FromPort carries
        // the drift instead, exactly as the sibling test above does, which
        // leaves this test about what it is actually for: a FAILED state write
        // warns rather than failing the run.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: async () => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
          }),
        });
        mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // The revert itself still reports success (exit 0, no PartialFailureError).
        expect(error).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const warned = warnSpy.mock.calls.flat().join('\n');
        expect(warned).toMatch(
          /could not record the value the provider actually applied: PreconditionFailed/
        );
        // go-to-k/cdkd#3307's remedy for this site, closed through
        // go-to-k/cdkd#3436's fold-in: the command names the stack AND the
        // region, on a labelled line of its own, gated by `isPasteableIdent`
        // in conjunction with the command gate. `for this stack` named
        // neither.
        expect(warned).toMatch(
          /^Revert with: cdkd drift TestStack --stack-region us-east-1 --revert$/m
        );
        expect(warned).toContain('re-run the command below once the state write can succeed');
        // Nothing runnable inside a prose quoted span -- the go-to-k/cdkd#3363
        // shape, and the half M14 pinned in both directions.
        expect(warned).not.toContain(`re-run 'cdkd drift --revert' for this stack`);
        expect(warned).not.toMatch(/'cdkd drift[^']*--revert[^']*'/);
        // go-to-k/cdkd#4476: no identity was returned, so the identity
        // sentence does not print.
        expect(warned).not.toContain('still holds the physical id');
        // The lock is still released.
        expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', 'us-east-1');
      });

      /**
       * The bag sent to `update()` starts as the AWS-CURRENT snapshot, so it
       * carries keys the baseline never declared. A provider that echoes one
       * back in a changed shape must NOT get it inserted into state — that is
       * `--accept` behavior reached through the back door.
       */
      it('ignores a narrowed key the baseline never declared', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            IpProtocol: 6,
            FromPort: 8080,
            Description: 'added in the console',
          }),
          update: async (
            _l: string,
            _p: string,
            _t: string,
            newProperties: Record<string, unknown>
          ) => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            // The provider re-shapes an AWS-only key it was handed.
            effectiveProperties: {
              ...newProperties,
              IpProtocol: 'tcp',
              Description: 'ADDED IN THE CONSOLE',
            },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        // `Description` is not in the baseline, so it must not be imported.
        expect(savedState.resources['Ingress1']!.observedProperties).toEqual({
          IpProtocol: 'tcp',
          FromPort: 443,
        });
      });

      /**
       * With no `observedProperties` the baseline is the raw TEMPLATE and
       * `buildRevertNewProperties` runs in `preserveUntemplated` mode, so the
       * value that was sent deliberately carries AWS-authored paths. Recording
       * such a VALUE into `properties` would make the desired baseline describe
       * AWS-side data and disable the #1160 removal derivation. A DROP is still
       * recorded — it removes, never imports.
       */
      it('records only DROPs, never a value, on a template-only baseline', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Route1: makeResource({
              physicalId: 'rtb-1|10.0.0.0/16',
              resourceType: 'AWS::EC2::Route',
              properties: {
                DestinationCidrBlock: '10.0.0.0/16',
                DestinationIpv6CidrBlock: '::/0',
                GatewayId: 'igw-1',
              },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            DestinationCidrBlock: '10.0.0.0/16',
            GatewayId: 'igw-2',
          }),
          update: async () => ({
            physicalId: 'rtb-1|10.0.0.0/16',
            wasReplaced: false,
            // Narrows one key away AND rewrites another.
            effectiveProperties: {
              DestinationCidrBlock: '10.0.0.0/16',
              GatewayId: 'igw-1-REWRITTEN',
            },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        const props = savedState.resources['Route1']!.properties;
        // The DROP landed...
        expect('DestinationIpv6CidrBlock' in props).toBe(false);
        // ...but the VALUE rewrite did not.
        expect(props['GatewayId']).toBe('igw-1');
      });

      it('does not treat a key-order difference as a narrowing', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: { Versioning: { Status: 'Enabled', MfaDelete: 'Disabled' } },
              observedProperties: { Versioning: { Status: 'Enabled', MfaDelete: 'Disabled' } },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            Versioning: { Status: 'Suspended', MfaDelete: 'Disabled' },
          }),
          update: async (
            _l: string,
            _p: string,
            _t: string,
            newProperties: Record<string, unknown>
          ) => {
            const versioning = newProperties['Versioning'] as Record<string, unknown>;
            return {
              physicalId: 'phys-b',
              wasReplaced: false,
              // Same members, rebuilt in the opposite key order.
              effectiveProperties: {
                Versioning: {
                  MfaDelete: versioning['MfaDelete'],
                  Status: versioning['Status'],
                },
              },
            };
          },
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('writes ONCE per stack for two narrowed resources, and forwards migrateLegacy', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce({
          ...makeState({
            Route1: makeResource({
              physicalId: 'rtb-1|10.0.0.0/16',
              resourceType: 'AWS::EC2::Route',
              properties: { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
              observedProperties: { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'igw-1' },
            }),
            Route2: makeResource({
              physicalId: 'rtb-2|10.1.0.0/16',
              resourceType: 'AWS::EC2::Route',
              properties: { DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
              observedProperties: { DestinationCidrBlock: '10.1.0.0/16', GatewayId: 'igw-1' },
            }),
          }),
          migrationPending: true,
        });
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            DestinationCidrBlock: '10.9.9.9/32',
            GatewayId: 'igw-drifted',
          }),
          update: async (
            _l: string,
            physicalId: string,
            _t: string,
            newProperties: Record<string, unknown>
          ) => ({
            physicalId,
            wasReplaced: false,
            effectiveProperties: { ...newProperties, GatewayId: 'igw-NARROWED' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        // ONE write for the whole stack, not one per resource.
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState, saveOptions] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Route1']!.observedProperties!['GatewayId']).toBe(
          'igw-NARROWED'
        );
        expect(savedState.resources['Route2']!.observedProperties!['GatewayId']).toBe(
          'igw-NARROWED'
        );
        expect(saveOptions?.migrateLegacy).toBe(true);
      });

      it('does NOT write state when effectiveProperties matches what was sent', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: { VersioningConfiguration: { Status: 'Enabled' } },
              observedProperties: { VersioningConfiguration: { Status: 'Enabled' } },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
          update: async (
            _logicalId: string,
            _physicalId: string,
            _resourceType: string,
            newProperties: Record<string, unknown>
          ) => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            effectiveProperties: { ...newProperties },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).not.toHaveBeenCalled();
      });
    });

    /**
     * go-to-k/cdkd#4476: `--revert` persisted only the narrowed
     * `effectiveProperties` delta, so the identity `update()` returned never
     * reached state. `SecurityGroupIngress` revokes and re-authorizes on any
     * change, minting a new `sgr-` id while the record kept the revoked one.
     */
    describe('identity returned by the revert (go-to-k/cdkd#4476)', () => {
      const ingressState = (attributes: Record<string, unknown> | undefined) =>
        makeState({
          Ingress1: makeResource({
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            resourceType: 'AWS::EC2::SecurityGroupIngress',
            properties: { IpProtocol: 'tcp', FromPort: 443, Description: 'web' },
            observedProperties: { IpProtocol: 'tcp', FromPort: 443, Description: 'web' },
            ...(attributes && { attributes }),
          }),
        });
      const driftedIngress = {
        readCurrentState: async () => ({
          IpProtocol: 'tcp',
          FromPort: 443,
          Description: 'edited out of band',
        }),
      };

      it('records the re-created rule id wholesale when the update replaced it', async () => {
        infoSpy.mockClear();
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old', Stale: 'from-old-rule' }));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            wasReplaced: true,
            attributes: { Id: 'sgr-new' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a revert that REPLACED the resource is a named
        // failure, never "reverted"; the record still takes what AWS holds.
        expect(error).toBeDefined();
        // A partly failed revert: PartialFailureError's exit 2.
        expect(exitSpy).toHaveBeenCalledWith(2);
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(
          'REPLACED the resource or changed its identity instead of reverting it in place'
        );
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState, saveOptions] = mockSaveState.mock.calls[0]!;
        const saved = savedState.resources['Ingress1']!;
        // Wholesale: a key the replaced rule carried does not survive.
        expect(saved.attributes).toEqual({ Id: 'sgr-new' });
        expect(saved.physicalId).toBe('sg-1|tcp|443|443|10.0.0.0/8');
        // Nothing else on the record moves.
        expect(saved.properties).toEqual({ IpProtocol: 'tcp', FromPort: 443, Description: 'web' });
        expect(saved.observedProperties).toEqual({
          IpProtocol: 'tcp',
          FromPort: 443,
          Description: 'web',
        });
        expect(saveOptions?.expectedEtag).toBe('"etag-1"');
        const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(info).toContain('recorded the identity the revert returned on 1 resource(s).');
        expect(info).not.toContain('the value the provider actually applied');
      });

      it('merges returned attributes key-wise for an in-place update', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old', Kept: 'still-true' }));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            wasReplaced: false,
            attributes: { Id: 'sgr-new' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Ingress1']!.attributes).toEqual({
          Id: 'sgr-new',
          Kept: 'still-true',
        });
      });

      it('records a replaced physical id and drops the attributes of what it removed', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({ physicalId: 'sg-2|tcp|443|443|10.0.0.0/8', wasReplaced: true }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a revert that REPLACED the resource is a named
        // failure, never "reverted"; the record still takes what AWS holds.
        expect(error).toBeDefined();
        // A partly failed revert: PartialFailureError's exit 2.
        expect(exitSpy).toHaveBeenCalledWith(2);
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(
          'REPLACED the resource or changed its identity instead of reverting it in place'
        );
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        const saved = savedState.resources['Ingress1']!;
        expect(saved.physicalId).toBe('sg-2|tcp|443|443|10.0.0.0/8');
        expect('attributes' in saved).toBe(false);
      });

      it.each([
        ['no attributes, same id', { physicalId: 'sg-1|tcp|443|443|10.0.0.0/8', wasReplaced: false }],
        [
          'the recorded attributes again',
          {
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            wasReplaced: true,
            attributes: { Id: 'sgr-old' },
          },
        ],
      ])('writes nothing when the answer carries %s', async (_label, answer) => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        const updateMock = vi.fn(async () => answer);
        mockRegistryGetProvider.mockReturnValue({ ...driftedIngress, update: updateMock });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a `wasReplaced` answer fails the revert, and
        // still writes nothing when it names the recorded identity.
        expect(error === undefined).toBe(!answer.wasReplaced);
        if (answer.wasReplaced) expect(exitSpy).toHaveBeenCalledWith(2);
        else expect(exitSpy).not.toHaveBeenCalled();
        // Positive control: the revert really ran, so the absence is the answer.
        expect(updateMock).toHaveBeenCalledTimes(1);
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('masks a NoEcho attribute before it is persisted', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: { VersioningConfiguration: { Status: 'Enabled' } },
              observedProperties: { VersioningConfiguration: { Status: 'Enabled' } },
              attributes: { Token: '***' },
            }),
          })
        );
        // The declaration is type-agnostic (`ResourceUpdateResult`); a bucket
        // carries it here only because detection compares this type.
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { Token: 'handler-secret-value', Plain: 'visible-value' },
            noEchoAttributeNames: ['Token'],
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        // Only the declared name is masked; an undeclared one is recorded.
        expect(savedState.resources['Bucket1']!.attributes).toEqual({
          Token: '***',
          Plain: 'visible-value',
        });
        expect(JSON.stringify(savedState)).not.toContain('handler-secret-value');
      });

      it('records a narrowing and the identity in ONE write', async () => {
        infoSpy.mockClear();
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
              attributes: { Id: 'sgr-old' },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: async () => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            attributes: { Id: 'sgr-new' },
            effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        const saved = savedState.resources['Ingress1']!;
        expect(saved.observedProperties).toEqual({ IpProtocol: 'tcp', FromPort: 443 });
        // The narrowing never rides `recordAfterRollbackUpdate`'s wholesale
        // `properties` arm: the template intent stays.
        expect(saved.properties).toEqual({ IpProtocol: 6, FromPort: 443 });
        expect(saved.attributes).toEqual({ Id: 'sgr-new' });
        const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(info).toContain(
          'recorded the value the provider actually applied on 1 resource(s) and the identity ' +
            'the revert returned on 1 resource(s).'
        );
      });

      it('records a replaced physical id on a record that holds no attributes', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState(undefined));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({ physicalId: 'sg-2|tcp|443|443|10.0.0.0/8', wasReplaced: true }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a revert that REPLACED the resource is a named
        // failure, never "reverted"; the record still takes what AWS holds.
        expect(error).toBeDefined();
        // A partly failed revert: PartialFailureError's exit 2.
        expect(exitSpy).toHaveBeenCalledWith(2);
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(
          'REPLACED the resource or changed its identity instead of reverting it in place'
        );
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Ingress1']!.physicalId).toBe('sg-2|tcp|443|443|10.0.0.0/8');
      });

      it('keeps a recorded attribute an over-broad mask-only needle would otherwise mask', async () => {
        // The revert registers the live value at a masked baseline leaf as a
        // mask-only needle. An attribute that happens to equal it is the
        // record's own clear value, not a secret: it must not be rewritten
        // to `***`, and an otherwise unchanged answer writes nothing.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: {
                VersioningConfiguration: { Status: 'Enabled' },
                Tags: [{ Key: 'Owner', Value: '***' }],
              },
              observedProperties: {
                VersioningConfiguration: { Status: 'Enabled' },
                Tags: [{ Key: 'Owner', Value: '***' }],
              },
              attributes: { BucketName: 'shared-name-value' },
            }),
          })
        );
        const updateMock = vi.fn(async () => ({
          physicalId: 'phys-b',
          wasReplaced: false,
          attributes: { BucketName: 'shared-name-value' },
        }));
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            VersioningConfiguration: { Status: 'Suspended' },
            Tags: [{ Key: 'Owner', Value: 'shared-name-value' }],
          }),
          update: updateMock,
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(updateMock).toHaveBeenCalledTimes(1);
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('leaves a CHANGED attribute masked when it equals an over-broad needle', async () => {
        // The keep restores only a value state already holds in the clear; a
        // value that differs from the record stays masked (fails safe).
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: {
                VersioningConfiguration: { Status: 'Enabled' },
                Tags: [{ Key: 'Owner', Value: '***' }],
              },
              observedProperties: {
                VersioningConfiguration: { Status: 'Enabled' },
                Tags: [{ Key: 'Owner', Value: '***' }],
              },
              attributes: { BucketName: 'old-name' },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            VersioningConfiguration: { Status: 'Suspended' },
            Tags: [{ Key: 'Owner', Value: 'shared-name-value' }],
          }),
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { BucketName: 'shared-name-value' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Bucket1']!.attributes).toEqual({ BucketName: '***' });
      });

      const maskedTagBucket = (attributes: Record<string, unknown>) =>
        makeState({
          Bucket1: makeResource({
            physicalId: 'phys-b',
            resourceType: 'AWS::S3::Bucket',
            properties: {
              VersioningConfiguration: { Status: 'Enabled' },
              Tags: [{ Key: 'Owner', Value: '***' }],
            },
            observedProperties: {
              VersioningConfiguration: { Status: 'Enabled' },
              Tags: [{ Key: 'Owner', Value: '***' }],
            },
            attributes,
          }),
        });
      const liveWithNeedle = async () => ({
        VersioningConfiguration: { Status: 'Suspended' },
        Tags: [{ Key: 'Owner', Value: 'shared-name-value' }],
      });

      it('masks a NoEcho-declared attribute even when the record holds it in the clear', async () => {
        // The keep must not undo a real `NoEcho` mask: a deploy would store
        // `***` there, so a legacy clear record is healed, not preserved.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(maskedTagBucket({ Token: 'clear-legacy-token' }));
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: liveWithNeedle,
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { Token: 'clear-legacy-token' },
            noEchoAttributeNames: ['Token'],
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(mockSaveState).toHaveBeenCalledTimes(1);
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Bucket1']!.attributes).toEqual({ Token: '***' });
      });

      it('masks every attribute under a whole-bag NoEcho declaration over a clear record', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(maskedTagBucket({ Token: 'clear-legacy-token' }));
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: liveWithNeedle,
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { Token: 'clear-legacy-token' },
            noEchoAttributes: true,
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Bucket1']!.attributes).toEqual({ Token: '***' });
      });

      it('still keeps an UNDECLARED attribute beside a NoEcho-declared one', async () => {
        // The other polarity: only the declared name is excluded from the keep.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          maskedTagBucket({ Token: '***', BucketName: 'shared-name-value' })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: liveWithNeedle,
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { Token: 'fresh-token', BucketName: 'shared-name-value' },
            noEchoAttributeNames: ['Token'],
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        // Token re-masks to the same `***`, BucketName keeps its clear value:
        // nothing differs from the record, so nothing is written.
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('writes nothing when the answer differs from the record only in key order', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        // Wholesale (`wasReplaced`) so the answer's own key order reaches the
        // comparison, and a nested value carrying the over-broad needle so
        // the keep's comparison sees a reordered object too.
        mockGetState.mockResolvedValueOnce(
          maskedTagBucket({
            Arn: 'arn:aws:s3:::b',
            Cfg: { Owner: 'shared-name-value', Mode: 'x' },
          })
        );
        const updateMock = vi.fn(async () => ({
          physicalId: 'phys-b',
          wasReplaced: true,
          attributes: {
            Cfg: { Mode: 'x', Owner: 'shared-name-value' },
            Arn: 'arn:aws:s3:::b',
            Gone: undefined,
          },
        }));
        mockRegistryGetProvider.mockReturnValue({ readCurrentState: liveWithNeedle, update: updateMock });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a revert that REPLACED the resource is a named
        // failure, never "reverted"; the record still takes what AWS holds.
        expect(error).toBeDefined();
        // A partly failed revert: PartialFailureError's exit 2.
        expect(exitSpy).toHaveBeenCalledWith(2);
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(
          'REPLACED the resource or changed its identity instead of reverting it in place'
        );
        expect(updateMock).toHaveBeenCalledTimes(1);
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('keeps the recorded physical id when an in-place answer names another', async () => {
        // Only a `wasReplaced` answer moves the id; an in-place one never does.
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({
            physicalId: 'sg-2|tcp|443|443|10.0.0.0/8',
            wasReplaced: false,
            attributes: { Id: 'sgr-new' },
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        // go-to-k/cdkd#6638: a revert that REPLACED the resource is a named
        // failure, never "reverted"; the record still takes what AWS holds.
        expect(error).toBeDefined();
        // A partly failed revert: PartialFailureError's exit 2.
        expect(exitSpy).toHaveBeenCalledWith(2);
        expect(errorSpy.mock.calls.flat().join('\n')).toContain(
          'REPLACED the resource or changed its identity instead of reverting it in place'
        );
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Ingress1']!.physicalId).toBe('sg-1|tcp|443|443|10.0.0.0/8');
        expect(savedState.resources['Ingress1']!.attributes).toEqual({ Id: 'sgr-new' });
      });

      it('records nothing and warns nothing when the provider answers undefined', async () => {
        infoSpy.mockClear();
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        const updateMock = vi.fn(async () => undefined);
        mockRegistryGetProvider.mockReturnValue({ ...driftedIngress, update: updateMock });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        expect(updateMock).toHaveBeenCalledTimes(1);
        expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('1 reverted');
        expect(warnSpy.mock.calls.flat().join('\n')).not.toContain('could not be recorded');
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('does not mask an attribute that echoes the resource\'s own input under NoEcho', async () => {
        // `recordNoEchoAttributeValues` excludes the resource's own resolved
        // property leaves, so a handler echoing its input into a NoEcho bag
        // does not mask cdkd's own value back at it (go-to-k/cdkd#3938).
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Bucket1: makeResource({
              physicalId: 'phys-b',
              resourceType: 'AWS::S3::Bucket',
              properties: {
                BucketName: 'own-input-name',
                VersioningConfiguration: { Status: 'Enabled' },
              },
              observedProperties: {
                BucketName: 'own-input-name',
                VersioningConfiguration: { Status: 'Enabled' },
              },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({
            BucketName: 'own-input-name',
            VersioningConfiguration: { Status: 'Suspended' },
          }),
          update: async () => ({
            physicalId: 'phys-b',
            wasReplaced: false,
            attributes: { Echo: 'own-input-name', Token: 'handler-only-secret' },
            noEchoAttributes: true,
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const [, , savedState] = mockSaveState.mock.calls[0]!;
        expect(savedState.resources['Bucket1']!.attributes).toEqual({
          Echo: 'own-input-name',
          Token: '***',
        });
      });

      it('warns and keeps the revert counted when the identity cannot be built', async () => {
        infoSpy.mockClear();
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        const attributes = {};
        Object.defineProperty(attributes, 'Id', {
          enumerable: true,
          get: () => {
            throw new Error('unreadable attribute');
          },
        });
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            wasReplaced: false,
            attributes,
          }),
        });

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const warned = warnSpy.mock.calls.flat().join('\n');
        expect(warned).toContain(
          'reverted, but the attributes the provider returned could not be recorded'
        );
        expect(warned).toContain('unreadable attribute');
        const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(info).toContain('1 reverted');
        expect(mockSaveState).not.toHaveBeenCalled();
      });

      it('names both losses, the revert command last, when a combined write fails', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          makeState({
            Ingress1: makeResource({
              physicalId: 'sgr-1',
              resourceType: 'AWS::EC2::SecurityGroupIngress',
              properties: { IpProtocol: 6, FromPort: 443 },
              observedProperties: { IpProtocol: 6, FromPort: 443 },
              attributes: { Id: 'sgr-old' },
            }),
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ IpProtocol: 6, FromPort: 8080 }),
          update: async () => ({
            physicalId: 'sgr-1',
            wasReplaced: false,
            attributes: { Id: 'sgr-new' },
            effectiveProperties: { IpProtocol: 'tcp', FromPort: 443 },
          }),
        });
        mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const warned = warnSpy.mock.calls.flat().join('\n');
        expect(warned).toContain(
          'could not record the value the provider actually applied and the identity the ' +
            'revert returned: PreconditionFailed.'
        );
        const identityAt = warned.indexOf('still holds the physical id');
        const revertAt = warned.search(/^Revert with: /m);
        expect(identityAt).toBeGreaterThan(-1);
        expect(revertAt).toBeGreaterThan(identityAt);
      });

      it('warns without a revert remedy when only the identity write fails', async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(ingressState({ Id: 'sgr-old' }));
        mockRegistryGetProvider.mockReturnValue({
          ...driftedIngress,
          update: async () => ({
            physicalId: 'sg-1|tcp|443|443|10.0.0.0/8',
            wasReplaced: false,
            attributes: { Id: 'sgr-new' },
          }),
        });
        mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));

        const { error } = await runDrift(['TestStack', '--revert', '--yes']);

        expect(error).toBeUndefined();
        const warned = warnSpy.mock.calls.flat().join('\n');
        expect(warned).toContain(
          'could not record the identity the revert returned: PreconditionFailed.'
        );
        expect(warned).toContain('still holds the physical id and attributes from before');
        // The revert landed, so the next drift has no difference to revert:
        // neither half of the narrowing's remedy may print.
        expect(warned).not.toContain('will report the same difference');
        expect(warned).not.toMatch(/^Revert with: /m);
        expect(mockReleaseLock).toHaveBeenCalledWith('TestStack', 'us-east-1');
      });
    });
  });

  describe('CC API fallback (PR J)', () => {
    it('falls back to CC API readCurrentState when the SDK provider lacks it', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Topic1: makeResource({
            physicalId: 'arn:aws:sns:us-east-1:123:Topic1',
            resourceType: 'AWS::SNS::Topic',
            // The SNS provider has its own readCurrentState in real
            // life, but for this test the registry returns a stub
            // without one to drive the fallback path.
            properties: { TopicName: 'Topic1' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({}); // no readCurrentState
      mockCcReadCurrentState.mockResolvedValueOnce({ TopicName: 'Topic1' });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(mockCcReadCurrentState).toHaveBeenCalledTimes(1);
      // Clean: CC API answer matched state.
      expect(output).toContain('✓ TestStack (us-east-1): no drift detected');
    });

    it('strips AWS-managed fields from CC API response before comparison', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Topic1: makeResource({
            physicalId: 'arn:aws:sns:us-east-1:123:Topic1',
            resourceType: 'AWS::SNS::Topic',
            properties: { TopicName: 'Topic1' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});
      // CC API returns timestamps + status that cdkd state never set —
      // these must be stripped, not surfaced as drift.
      mockCcReadCurrentState.mockResolvedValueOnce({
        TopicName: 'Topic1',
        CreationDate: '2024-01-01T00:00:00Z',
        LastModifiedTime: '2024-06-01T00:00:00Z',
        Status: 'Active',
      });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('✓ TestStack (us-east-1): no drift detected');
    });

    it('reports deny-listed types as drift unknown without calling CC API', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          // A deny-listed type (the test entry the mock above adds).
          Denied1: makeResource({
            physicalId: 'd-0123',
            resourceType: 'AWS::Test::DenyListed',
            properties: { Name: 'core' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});

      const { output, error } = await runDrift(['TestStack']);

      // The non-zero exit reached the mocked `process.exit`, nothing else threw.
      expect((error as Error | undefined)?.message).toBe('__exit__');
      expect(mockCcReadCurrentState).not.toHaveBeenCalled();
      expect(output).toContain('? Denied1 (AWS::Test::DenyListed)');
      expect(output).toContain('1 unsupported');
      // Drift unknown is an incomplete comparison (go-to-k/cdkd#6696).
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('treats CC API ResourceNotFound (undefined) as drift unknown', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Foo: makeResource({
            physicalId: 'foo',
            resourceType: 'AWS::SomeService::SomeType',
            properties: { Bar: 1 },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});
      // Default mock returns undefined — simulates "resource gone from AWS".

      const { output, error } = await runDrift(['TestStack']);

      // The non-zero exit reached the mocked `process.exit`, nothing else threw.
      expect((error as Error | undefined)?.message).toBe('__exit__');
      expect(mockCcReadCurrentState).toHaveBeenCalledTimes(1);
      expect(output).toContain('? Foo (AWS::SomeService::SomeType)');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });
  });

  it('--all checks every stack in the bucket', async () => {
    mockListStacks.mockResolvedValueOnce([
      { stackName: 'StackA', region: 'us-east-1' },
      { stackName: 'StackB', region: 'us-west-2' },
    ]);
    mockGetState.mockImplementation(async (stackName, region) => ({
      state: {
        version: 2,
        stackName,
        region,
        resources: {
          Bucket1: makeResource({
            physicalId: `${stackName}-b`,
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: `${stackName}-b` },
          }),
        },
        outputs: {},
        lastModified: 0,
      },
      etag: '"etag-1"',
    }));
    mockRegistryGetProvider.mockImplementation(() => ({
      readCurrentState: async (physicalId: string) => ({ BucketName: physicalId }),
    }));

    const { output, error } = await runDrift(['--all']);

    expect(error).toBeUndefined();
    expect(output).toContain('✓ StackA (us-east-1): no drift detected');
    expect(output).toContain('✓ StackB (us-west-2): no drift detected');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  /**
   * go-to-k/cdkd#6696: the exit code aggregates over every stack. One stack
   * whose only gap is a drift-unknown resource makes the whole run exit 2
   * beside a clean one, and drift anywhere still outranks it with 1.
   */
  describe('multi-stack exit aggregation with a drift-unknown resource (go-to-k/cdkd#6696)', () => {
    const stageStacks = (byStack: Record<string, Record<string, ResourceState>>): void => {
      mockListStacks.mockResolvedValueOnce(
        Object.keys(byStack).map((stackName) => ({ stackName, region: 'us-east-1' }))
      );
      mockGetState.mockImplementation(async (stackName: string, region: string) => {
        const st = makeState(byStack[stackName] ?? {});
        return { ...st, state: { ...st.state, stackName, region } };
      });
      // A bucket reads back as its physical id; an SNS topic is the drifted
      // one; any other type has no reader (drift unknown).
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::S3::Bucket'
          ? { readCurrentState: async (physicalId: string) => ({ BucketName: physicalId }) }
          : type === 'AWS::SNS::Topic'
            ? { readCurrentState: async () => ({ TopicName: 'changed' }) }
            : { readCurrentState: async () => undefined }
      );
    };
    const bucket = (name: string): ResourceState =>
      makeResource({ physicalId: name, resourceType: 'AWS::S3::Bucket', properties: { BucketName: name } });
    const unreadable = (): ResourceState =>
      makeResource({ physicalId: 'x', resourceType: 'AWS::Some::Unreadable', properties: { A: 1 } });

    afterEach(() => {
      mockGetState.mockReset();
      mockRegistryGetProvider.mockReset();
    });

    it('an unsupported-only stack beside a clean one exits 2', async () => {
      stageStacks({ Clean: { B: bucket('b') }, Gap: { U: unreadable() } });

      const { output, error } = await runDrift(['--all']);

      expect(output).toContain('✓ Clean (us-east-1): no drift detected (1 resource checked, 0 unsupported)\n');
      expect(output).toContain('⚠ Gap (us-east-1): no drift detected, but NOTHING was compared');
      expect(exitSpy).toHaveBeenCalledWith(2);
      expect(exitSpy).not.toHaveBeenCalledWith(1);
      expect((error as Error | undefined)?.message).toBe('__exit__');
    });

    it('adding a drifted stack makes the same run exit 1', async () => {
      stageStacks({
        Clean: { B: bucket('b') },
        Gap: { U: unreadable() },
        Drifted: {
          T: makeResource({ physicalId: 't', resourceType: 'AWS::SNS::Topic', properties: { TopicName: 'orig' } }),
        },
      });

      const { output, error } = await runDrift(['--all']);

      expect(output).toContain('Drifted (us-east-1): drift detected on 1 resource');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(exitSpy).not.toHaveBeenCalledWith(2);
      expect((error as Error | undefined)?.message).toBe('__exit__');
    });
  });

  /**
   * Issue #1515: `AWS::S3::BucketPolicy` reported permanent phantom drift on
   * `PolicyDocument.Statement[].Principal.AWS` because AWS renders an IAM role
   * principal as either its ARN or its `AROA…` unique id and re-canonicalizes on
   * write — so `--revert` reported success and the next `cdkd drift` reported the
   * identical difference. Two back-to-back runs of the `drift-revert` fixture on
   * 2026-08-10 differed for exactly this reason with no code change in between.
   */
  describe('cdkd drift: IAM principal ARN vs unique id (issue #1515)', () => {
    const ROLE_ARN =
      'arn:aws:iam::123456789012:role/CdkdDriftRevertExample-CustomS3AutoDeleteObjectsCustomR-30ff9234';
    const ROLE_UNIQUE_ID = 'AROAXXXJN2LNV2SMSFATO';

    const policyProps = (principal: string): Record<string, unknown> => ({
      Bucket: 'my-bucket',
      PolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: principal },
            Action: 's3:GetBucket*',
            Resource: 'arn:aws:s3:::my-bucket',
          },
        ],
      },
    });

    const arrangeBucketPolicy = (baselinePrincipal: string, awsPrincipal: string): void => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          DriftBucketPolicy: makeResource({
            physicalId: 'my-bucket',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(baselinePrincipal),
            observedProperties: policyProps(baselinePrincipal),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(awsPrincipal),
      });
    };

    it('reports no drift when the two sides hold two spellings of ONE principal', async () => {
      arrangeBucketPolicy(ROLE_UNIQUE_ID, ROLE_ARN);
      mockIamSend.mockResolvedValue({ Role: { Arn: ROLE_ARN, RoleId: ROLE_UNIQUE_ID } });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(mockIamSend).toHaveBeenCalledTimes(1);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('still reports drift when the unique id belongs to a DIFFERENT principal', async () => {
      arrangeBucketPolicy(ROLE_UNIQUE_ID, ROLE_ARN);
      mockIamSend.mockResolvedValue({ Role: { Arn: ROLE_ARN, RoleId: 'AROASOMEOTHERROLE99' } });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('drift detected');
      expect(output).toContain('PolicyDocument');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('still reports drift when the lookup fails (deleted role / missing iam:GetRole)', async () => {
      arrangeBucketPolicy(ROLE_UNIQUE_ID, ROLE_ARN);
      mockIamSend.mockRejectedValue(new Error('NoSuchEntity'));

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('drift detected');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('makes no IAM call for a policy with no unique-id principal', async () => {
      arrangeBucketPolicy(ROLE_ARN, ROLE_ARN);

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('no drift detected');
      expect(mockIamSend).not.toHaveBeenCalled();
    });

    it('still reports drift when the lookup answers about a DIFFERENT entity', async () => {
      // `GetRole` is account-local and takes a NAME, so a cross-account ARN or
      // one under another IAM path resolves to THIS account's same-named role.
      // Without the response-ARN round-trip the pass would "prove" two
      // different principals equal and collapse a real change — the one way it
      // could hide drift.
      arrangeBucketPolicy(ROLE_UNIQUE_ID, ROLE_ARN);
      mockIamSend.mockResolvedValue({
        Role: {
          Arn: 'arn:aws:iam::999999999999:role/CdkdDriftRevertExample-CustomS3AutoDeleteObjectsCustomR-30ff9234',
          RoleId: ROLE_UNIQUE_ID,
        },
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('drift detected');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('canonicalizes a USER principal through GetUser', async () => {
      const userArn = 'arn:aws:iam::123456789012:user/deployer';
      const userUniqueId = 'AIDAXXXJN2LNV2SMSFATO';
      arrangeBucketPolicy(userUniqueId, userArn);
      mockIamSend.mockResolvedValue({ User: { Arn: userArn, UserId: userUniqueId } });

      const { output, error } = await runDrift(['TestStack']);

      expect(error).toBeUndefined();
      expect(output).toContain('no drift detected');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('warns ONCE when the IAM lookup is denied, and stays quiet for a deleted role', async () => {
      // A missing `iam:GetRole` otherwise surfaces as unexplained permanent
      // drift, visible only under --verbose. The classification is on the
      // error NAME, never the message: IAM's NoSuchEntity text embeds the ROLE
      // NAME, so `The role with name AccessDeniedHandler cannot be found`
      // would otherwise be reported as a permission problem.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          PolicyA: makeResource({
            physicalId: 'bucket-a',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
          PolicyB: makeResource({
            physicalId: 'bucket-b',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID.replace('FATO', 'FATX')),
            observedProperties: policyProps(ROLE_UNIQUE_ID.replace('FATO', 'FATX')),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(ROLE_ARN),
      });
      const denied = Object.assign(new Error('User is not authorized to perform: iam:GetRole'), {
        name: 'AccessDeniedException',
      });
      mockIamSend.mockRejectedValue(denied);

      await runDrift(['TestStack']);

      const denialWarnings = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('Cannot read IAM principals'));
      expect(denialWarnings).toHaveLength(1);
      // The raw AWS message names the CALLER's principal + account, so it must
      // not ride the warn line.
      expect(denialWarnings[0]).not.toContain('User is not authorized to perform');
      expect(denialWarnings[0]).toContain('or re-run with --verbose for the full error.');
    });

    it('warns without the --verbose re-run hint on a --verbose run (go-to-k/cdkd#6162)', async () => {
      registerVerboseRunProbe(() => true);
      try {
      // A missing `iam:GetRole` otherwise surfaces as unexplained permanent
      // drift, visible only under --verbose. The classification is on the
      // error NAME, never the message: IAM's NoSuchEntity text embeds the ROLE
      // NAME, so `The role with name AccessDeniedHandler cannot be found`
      // would otherwise be reported as a permission problem.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          PolicyA: makeResource({
            physicalId: 'bucket-a',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
          PolicyB: makeResource({
            physicalId: 'bucket-b',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID.replace('FATO', 'FATX')),
            observedProperties: policyProps(ROLE_UNIQUE_ID.replace('FATO', 'FATX')),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(ROLE_ARN),
      });
      const denied = Object.assign(new Error('User is not authorized to perform: iam:GetRole'), {
        name: 'AccessDeniedException',
      });
      mockIamSend.mockRejectedValue(denied);

      await runDrift(['TestStack']);

      const denialWarnings = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('Cannot read IAM principals'));
      expect(denialWarnings).toHaveLength(1);
      // The raw AWS message names the CALLER's principal + account, so it must
      // not ride the warn line.
      expect(denialWarnings[0]).not.toContain('User is not authorized to perform');
        expect(denialWarnings[0]).toContain('to resolve it (the full error is in the debug output).');
        expect(denialWarnings[0]).not.toContain('re-run');
          } finally {
        registerVerboseRunProbe(() => false);
      }
    });

    it('does not warn about permissions when the role is simply GONE', async () => {
      arrangeBucketPolicy(ROLE_UNIQUE_ID, ROLE_ARN);
      mockIamSend.mockRejectedValue(
        Object.assign(
          new Error('The role with name AccessDeniedHandlerRole cannot be found.'),
          { name: 'NoSuchEntityException' }
        )
      );

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('drift detected');
      expect(
        warnSpy.mock.calls.map((c) => String(c[0])).some((m) => m.includes('Cannot read IAM'))
      ).toBe(false);
    });

    it.each([
      ['a throttle', { name: 'ThrottlingException' }],
      ['a cut connection', { code: 'ECONNRESET' }],
    ])('caches a conclusive failure but NOT %s', async (_what, failure) => {
      // Caching a throttle would poison the rest of the run: every later
      // resource sharing the principal inherits the phantom drift, and
      // `--revert` then pushes the AROA form at S3, which rejects it.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          PolicyA: makeResource({
            physicalId: 'bucket-a',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
          PolicyB: makeResource({
            physicalId: 'bucket-b',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(ROLE_ARN),
      });
      mockIamSend.mockRejectedValue(
        Object.assign(new Error('not answered'), failure)
      );

      await runDrift(['TestStack']);

      // Both resources tried — the first failure was NOT cached.
      expect(mockIamSend).toHaveBeenCalledTimes(2);
    });

    it('caches a DEFINITIVE failure so a deleted role costs one call, not one per resource', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          PolicyA: makeResource({
            physicalId: 'bucket-a',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
          PolicyB: makeResource({
            physicalId: 'bucket-b',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(ROLE_ARN),
      });
      mockIamSend.mockRejectedValue(
        Object.assign(new Error('Role not found'), { name: 'NoSuchEntityException' })
      );

      await runDrift(['TestStack']);

      expect(mockIamSend).toHaveBeenCalledTimes(1);
    });

    it('resolves one ARN ONCE across resources that share it', async () => {
      // The per-command cache is the reason the lookup is affordable at all;
      // a single-resource fixture would pass with no cache whatsoever.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          PolicyA: makeResource({
            physicalId: 'bucket-a',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
          PolicyB: makeResource({
            physicalId: 'bucket-b',
            resourceType: 'AWS::S3::BucketPolicy',
            properties: policyProps(ROLE_UNIQUE_ID),
            observedProperties: policyProps(ROLE_UNIQUE_ID),
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => policyProps(ROLE_ARN),
      });
      mockIamSend.mockResolvedValue({ Role: { Arn: ROLE_ARN, RoleId: ROLE_UNIQUE_ID } });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('no drift detected');
      expect(mockIamSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('a parent drifts its nested stacks with it (go-to-k/cdkd#4533)', () => {
    const NESTED_ROW = 'AWS::CloudFormation::Stack';
    // A record per name; `Parent` holds one nested row per direct child named
    // in `children`, and every `~` record holds one queue.
    const stageNested = (
      refs: Array<{ stackName: string; region?: string }>,
      children: Record<string, string[]> = { Parent: ['Child'] }
    ): void => {
      mockListStacks.mockResolvedValueOnce(refs);
      mockGetState.mockImplementation(async (name: string, region: string) => {
        if (!refs.some((r) => r.stackName === name && r.region === region)) return null;
        const resources: Record<string, ResourceState> = {};
        for (const child of children[name] ?? []) {
          resources[child] = makeResource({
            physicalId: `arn:cdkd-local:cloudformation:${region}:000000000000:stack/${name}~${child}/x`,
            resourceType: NESTED_ROW,
            properties: {},
          });
        }
        if (name.includes('~')) {
          resources['Queue'] = makeResource({
            physicalId: `https://sqs/${name}`,
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: name },
          });
        }
        const st = makeState(resources);
        return { ...st, state: { ...st.state, stackName: name, region } };
      });
    };
    // The queue under `deletedIn` reads back as gone; every other queue matches.
    const readQueues = (deletedIn?: string): void => {
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? {
              readCurrentState: async (physicalId: string) =>
                physicalId === `https://sqs/${deletedIn}`
                  ? RESOURCE_NOT_FOUND
                  : { QueueName: physicalId.slice('https://sqs/'.length) },
            }
          : {}
      );
    };
    // The stacks the HUMAN report has a block for, in order. Not `getState`'s
    // calls: a nested record's producer-region evidence reads its ancestors too.
    const reportedStacks = (output: string): string[] =>
      [...output.matchAll(/^\s*(?:✓|⚠) (\S+) \(([^)]+)\):/gm)].map((m) => `${m[1]}@${m[2]}`);
    const jsonStacks = (output: string): string[] =>
      (JSON.parse(output) as Array<{ stack: string; region: string }>).map(
        (r) => `${r.stack}@${r.region}`
      );
    const warned = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

    afterEach(() => {
      mockGetState.mockReset();
      mockRegistryGetProvider.mockReset();
    });

    it('reports a resource deleted inside a nested stack and exits 1 when the PARENT is named', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues('Parent~Child');

      const { output } = await runDrift(['Parent']);

      expect(reportedStacks(output)).toEqual(['Parent@us-east-1', 'Parent~Child@us-east-1']);
      // A parent holding only nested rows: covered, not "NOTHING was compared".
      expect(output).toContain(
        '✓ Parent (us-east-1): no drift detected here — 1 nested stack, each checked in its own block'
      );
      expect(output).not.toContain('NOTHING was compared');
      expect(output).toContain('Parent~Child (us-east-1): drift detected on 1 resource');
      expect(output).toContain('  - Queue (AWS::SQS::Queue) — DELETED outside cdkd');
      // The nested row is covered by the child's own block: no `drift unknown`.
      expect(output).not.toContain(`? Child (${NESTED_ROW})`);
      expect(output).not.toContain('drift unknown');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('a clean parent and child exit 0, the nested row reported skipped in --json', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues();

      const { output, error } = await runDrift(['Parent', '--json']);

      expect(error).toBeUndefined();
      const reports = JSON.parse(output) as Array<Record<string, unknown>>;
      expect(reports.map((r) => r['stack'])).toEqual(['Parent', 'Parent~Child']);
      expect(reports[0]!['skipped']).toEqual([{ logicalId: 'Child', type: NESTED_ROW }]);
      expect(reports[0]!['notSupported']).toEqual([]);
      expect(reports[1]!['clean']).toEqual([
        { logicalId: 'Queue', type: 'AWS::SQS::Queue', referencesUnresolved: false },
      ]);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('a drift-unknown resource in the CHILD exits 2, and the parent keeps its nested-only line (go-to-k/cdkd#6696)', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      // The child's queue has no read-back at all.
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue' ? { readCurrentState: async () => undefined } : {}
      );

      const { output, error } = await runDrift(['Parent']);

      expect(output).toContain(
        '✓ Parent (us-east-1): no drift detected here — 1 nested stack, each checked in its own block'
      );
      expect(output).toContain('⚠ Parent~Child (us-east-1): no drift detected, but NOTHING was compared');
      expect(output).toContain('? Queue (AWS::SQS::Queue)');
      expect(output).not.toContain('✓ Parent~Child');
      expect(exitSpy).toHaveBeenCalledWith(2);
      expect(exitSpy).not.toHaveBeenCalledWith(1);
      expect((error as Error | undefined)?.message).toBe('__exit__');
    });

    it('naming only the child is unchanged: the parent is not read', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues('Parent~Child');

      const { output } = await runDrift(['Parent~Child']);

      expect(reportedStacks(output)).toEqual(['Parent~Child@us-east-1']);
      expect(output).toContain('  - Queue (AWS::SQS::Queue) — DELETED outside cdkd');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it("reports a nested row whose own record is gone as DELETED, naming the record, exit 1", async () => {
      stageNested([{ stackName: 'Parent', region: 'us-east-1' }]);
      readQueues();

      const { output } = await runDrift(['Parent']);

      expect(output).toContain('Parent (us-east-1): drift detected on 1 resource');
      expect(output).toContain(
        `  - Child (${NESTED_ROW}) — RECORD MISSING: its nested stack's own state record ` +
          'Parent~Child is not in state.'
      );
      // `cdkd state orphan` is one way the record goes: cdkd, not "outside cdkd".
      expect(output).not.toContain(`Child (${NESTED_ROW}) — DELETED outside cdkd`);
      // No AWS read stands behind it, so it must not say AWS answered.
      expect(output).not.toContain('AWS reports it does not exist');
      expect(exitSpy).toHaveBeenCalledWith(1);

      exitSpy.mockClear();
      stageNested([{ stackName: 'Parent', region: 'us-east-1' }]);
      const json = await runDrift(['Parent', '--json']);
      const [report] = JSON.parse(json.output) as Array<Record<string, unknown>>;
      expect(report!['deleted']).toEqual([
        { logicalId: 'Child', type: NESTED_ROW, nestedStackRecordMissing: true },
      ]);
      expect(report!['notSupported']).toEqual([]);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('--all reports each record once', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues();

      const { output } = await runDrift(['--all', '--json']);

      expect(jsonStacks(output)).toEqual(['Parent@us-east-1', 'Parent~Child@us-east-1']);
      const reports = JSON.parse(output) as Array<Record<string, unknown>>;
      expect(reports[0]!['skipped']).toEqual([{ logicalId: 'Child', type: NESTED_ROW }]);
    });

    it('naming the parent AND the child reports the child once', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues();

      const { output } = await runDrift(['Parent~Child', 'Parent', '--json']);

      expect(jsonStacks(output)).toEqual(['Parent~Child@us-east-1', 'Parent@us-east-1']);
    });

    it('with no name, one parent and its nested stacks are the single stack in state', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      readQueues('Parent~Child');

      const { output } = await runDrift([]);

      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
        'Multiple stacks found'
      );
      expect(reportedStacks(output)).toEqual(['Parent@us-east-1', 'Parent~Child@us-east-1']);
      expect(output).toContain('  - Queue (AWS::SQS::Queue) — DELETED outside cdkd');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('with no name, two top-level stacks are still ambiguous, and their nested records are not listed', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
        { stackName: 'Other', region: 'us-east-1' },
      ]);
      errorSpy.mockClear();

      await runDrift([]);

      const message = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(message).toContain(
        'Multiple stacks found in state: Parent (us-east-1), Other (us-east-1).'
      );
      expect(mockGetState).not.toHaveBeenCalled();
    });

    it('with no name, a nested record whose parent record is gone is a stack of its own', async () => {
      stageNested([{ stackName: 'Parent~Child', region: 'us-east-1' }]);
      readQueues();

      const { output, error } = await runDrift([]);

      expect(error).toBeUndefined();
      expect(reportedStacks(output)).toEqual(['Parent~Child@us-east-1']);
    });

    it('with no name, such a record is listed beside another top-level stack', async () => {
      stageNested([
        { stackName: 'Parent~Child', region: 'us-east-1' },
        { stackName: 'Other', region: 'us-east-1' },
      ]);
      errorSpy.mockClear();

      await runDrift([]);

      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'Multiple stacks found in state: Parent~Child (us-east-1), Other (us-east-1).'
      );
    });

    it('a parent with its own resource keeps the ordinary summary beside a covered nested row', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      const base = mockGetState.getMockImplementation()!;
      mockGetState.mockImplementation(async (name: string, region: string) => {
        const got = await base(name, region);
        if (got && name === 'Parent') {
          got.state.resources['Own'] = makeResource({
            physicalId: 'https://sqs/Own',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'Own' },
          });
        }
        return got;
      });
      readQueues();

      const { output } = await runDrift(['Parent']);

      expect(output).toContain('✓ Parent (us-east-1): no drift detected (1 resource checked, 0 unsupported)');
      expect(output).not.toContain('no drift detected here');
    });

    it('a parent with a nested row and a Custom Resource keeps the NOTHING-compared warning', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      const base = mockGetState.getMockImplementation()!;
      mockGetState.mockImplementation(async (name: string, region: string) => {
        const got = await base(name, region);
        if (got && name === 'Parent') {
          got.state.resources['Deploy'] = makeResource({
            physicalId: 'cr-1',
            resourceType: 'Custom::CDKBucketDeployment',
            properties: {},
          });
        }
        return got;
      });
      readQueues();

      const { output } = await runDrift(['Parent']);

      // The Custom Resource is never compared, so this block's own claim stays the warning.
      expect(output).toContain(
        '⚠ Parent (us-east-1): no drift detected, but NOTHING was compared — 0 of 2 resources checked (0 unsupported, 2 skipped)'
      );
      expect(output).not.toContain('no drift detected here');
    });

    it('names how many nested stacks a nested-only parent covers', async () => {
      stageNested(
        [
          { stackName: 'Parent', region: 'us-east-1' },
          { stackName: 'Parent~A', region: 'us-east-1' },
          { stackName: 'Parent~B', region: 'us-east-1' },
        ],
        { Parent: ['A', 'B'] }
      );
      readQueues();

      const { output } = await runDrift(['Parent']);

      expect(output).toContain(
        '✓ Parent (us-east-1): no drift detected here — 2 nested stacks, each checked in its own block'
      );
    });

    it('walks every depth parent-first, and keeps a sibling sharing a name prefix out', async () => {
      stageNested(
        [
          { stackName: 'Parent~B', region: 'us-east-1' },
          { stackName: 'Parent~A~G', region: 'us-east-1' },
          { stackName: 'Parent', region: 'us-east-1' },
          { stackName: 'Parent~A', region: 'us-east-1' },
          { stackName: 'Parent~AB', region: 'us-east-1' },
          { stackName: 'ParentX', region: 'us-east-1' },
          { stackName: 'ParentX~A', region: 'us-east-1' },
        ],
        { Parent: ['A', 'AB', 'B'], 'Parent~A': ['G'] }
      );
      readQueues();

      const { output } = await runDrift(['Parent', '--json']);

      expect(jsonStacks(output)).toEqual([
        'Parent@us-east-1',
        'Parent~A@us-east-1',
        'Parent~A~G@us-east-1',
        'Parent~AB@us-east-1',
        'Parent~B@us-east-1',
      ]);
      const reports = JSON.parse(output) as Array<Record<string, unknown>>;
      expect(reports[1]!['skipped']).toEqual([{ logicalId: 'G', type: NESTED_ROW }]);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it("takes only the parent's region: a same-named child elsewhere is neither read nor counted", async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent', region: 'eu-west-1' },
        { stackName: 'Parent~Child', region: 'eu-west-1' },
      ]);
      readQueues();

      const { output } = await runDrift(['Parent', '--stack-region', 'us-east-1', '--json']);

      expect(jsonStacks(output)).toEqual(['Parent@us-east-1']);
      const [report] = JSON.parse(output) as Array<Record<string, unknown>>;
      // The us-east-1 parent's own child record is the one that is missing.
      expect(report!['deleted']).toEqual([
        { logicalId: 'Child', type: NESTED_ROW, nestedStackRecordMissing: true },
      ]);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('--revert reverts a drifted resource inside a nested stack named through its parent', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      const update = vi.fn(async () => ({ physicalId: 'https://sqs/Parent~Child', wasReplaced: false }));
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => ({ QueueName: 'changed' }), update }
          : {}
      );

      await runDrift(['Parent', '--revert', '--yes']);

      expect(update).toHaveBeenCalledTimes(1);
      // The revert runs under the CHILD's own lock, as naming it would.
      expect(mockAcquireLock.mock.calls.map((c) => (c as unknown[]).slice(0, 2))).toEqual([
        ['Parent~Child', 'us-east-1'],
      ]);
    });

    it('--revert refuses a nested row whose record is gone, without claiming AWS answered', async () => {
      stageNested([{ stackName: 'Parent', region: 'us-east-1' }]);
      readQueues();

      await runDrift(['Parent', '--revert', '--yes']);

      expect(mockSaveState).not.toHaveBeenCalled();
      expect(warned()).toContain(
        `Child (${NESTED_ROW}): NOT reverted — its nested stack's own state record Parent~Child is not in state.`
      );
      // An interrupted `--migrate-from-cloudformation` import leaves this shape
      // with the resources live: the remedy names that route BEFORE any
      // untracked-resource advice, and never tells the user to delete them.
      expect(warned()).toContain(
        "If the parent was imported with 'cdkd import --migrate-from-cloudformation' and that " +
          'import stopped part-way, its nested stacks were not recorded yet: re-run that import ' +
          'with --force, which rebuilds the parent record from the stack and then records them.'
      );
      expect(warned()).toContain('may still exist in AWS');
      expect(warned()).not.toMatch(/delete them/);
      expect(warned()).not.toContain('AWS reports this resource no longer exists');
      // The run's closing line counts it apart from AWS-confirmed deletions.
      const closing = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(closing).toContain(
        "1 nested stack(s) whose state record is gone were not reverted; each is named above."
      );
      expect(closing).not.toContain('deleted outside cdkd were not');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--accept refuses a nested row whose record is gone, writing nothing', async () => {
      stageNested([{ stackName: 'Parent', region: 'us-east-1' }]);
      readQueues();

      await runDrift(['Parent', '--accept', '--yes']);

      expect(mockSaveState).not.toHaveBeenCalled();
      expect(warned()).toContain(
        `Child (${NESTED_ROW}): NOT accepted — its nested stack's own state record Parent~Child is not in state.`
      );
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        '1 nested stack(s) whose state record is gone were not accepted; each is named above.'
      );
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('the closing line names both kinds when a run refuses both', async () => {
      // `Parent~A` is checked and its queue is gone in AWS; `Parent~B`'s record is gone.
      stageNested(
        [
          { stackName: 'Parent', region: 'us-east-1' },
          { stackName: 'Parent~A', region: 'us-east-1' },
        ],
        { Parent: ['A', 'B'] }
      );
      readQueues('Parent~A');

      await runDrift(['Parent', '--revert', '--yes']);

      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        '1 resource(s) deleted outside cdkd and 1 nested stack(s) whose state record is gone ' +
          'were not reverted; each is named above.'
      );
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--accept writes a drifted nested resource into the CHILD record, reached through its parent', async () => {
      stageNested([
        { stackName: 'Parent', region: 'us-east-1' },
        { stackName: 'Parent~Child', region: 'us-east-1' },
      ]);
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue' ? { readCurrentState: async () => ({ QueueName: 'changed' }) } : {}
      );

      await runDrift(['Parent', '--accept', '--yes']);

      expect(mockSaveState.mock.calls.map((c) => c.slice(0, 2))).toEqual([
        ['Parent~Child', 'us-east-1'],
      ]);
    });
  });

  describe('a resource deleted outside cdkd (go-to-k/cdkd#4283)', () => {
    const stageDeleted = (extra: Record<string, ResourceState> = {}): void => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Queue1: makeResource({
            physicalId: 'https://sqs/queue-1',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'queue-1' },
          }),
          ...extra,
        })
      );
    };
    const warned = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');

    it('reports it as DELETED drift and exits 1, not as an unsupported type', async () => {
      stageDeleted();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
      });

      const { output } = await runDrift(['TestStack']);

      expect(output).toContain('drift detected on 1 resource');
      expect(output).toContain('  - Queue1 (AWS::SQS::Queue) — DELETED outside cdkd');
      // Not "run cdkd deploy": a deploy diffs against state and recreates nothing.
      expect(output).not.toContain("Run 'cdkd deploy'");
      expect(output).not.toContain('drift unknown');
      expect(output).not.toContain('no drift detected');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('keeps `undefined` meaning "no read path": unsupported, exit 2 not 1', async () => {
      // The negative control: the sentinel, not the absence of a bag, is what
      // reports a deletion. Drift unknown exits 2 (go-to-k/cdkd#6696), a
      // deletion 1, so the code still tells the two apart.
      stageDeleted();
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => undefined });

      const { output, error } = await runDrift(['TestStack']);

      // The non-zero exit reached the mocked `process.exit`, nothing else threw.
      expect((error as Error | undefined)?.message).toBe('__exit__');
      expect(output).toContain('drift unknown');
      expect(output).not.toContain('DELETED');
      expect(exitSpy).toHaveBeenCalledWith(2);
      expect(exitSpy).not.toHaveBeenCalledWith(1);
    });

    it('lists it under `deleted` in --json, never under `notSupported`', async () => {
      stageDeleted();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
      });

      const { output } = await runDrift(['TestStack', '--json']);

      const [report] = JSON.parse(output) as Array<Record<string, unknown>>;
      expect(report!['deleted']).toEqual([{ logicalId: 'Queue1', type: 'AWS::SQS::Queue' }]);
      expect(report!['notSupported']).toEqual([]);
      expect(report!['drifted']).toEqual([]);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('maps the Cloud Control fallback sentinel to `deleted` too', async () => {
      stageDeleted();
      // A provider with no `readCurrentState` routes the read through Cloud Control.
      mockRegistryGetProvider.mockReturnValue({});
      mockCcReadCurrentState.mockResolvedValue(
        RESOURCE_NOT_FOUND as unknown as Record<string, unknown>
      );

      const { output } = await runDrift(['TestStack', '--json']);

      const [report] = JSON.parse(output) as Array<Record<string, unknown>>;
      expect(report!['deleted']).toEqual([{ logicalId: 'Queue1', type: 'AWS::SQS::Queue' }]);
      expect(report!['notSupported']).toEqual([]);
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('builds the Cloud Control fallback in the stack region', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'eu-west-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Queue1: makeResource({ physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({});
      const ccRegions: Array<string | undefined> = [];
      mockCcReadCurrentState.mockImplementation(async () => {
        ccRegions.push(`${awsScope.ccRegion}/${awsScope.region}`);
        return { QueueName: 'q' };
      });

      await runDrift(['TestStack', '--region', 'us-east-1']);

      expect(ccRegions).toEqual(['eu-west-1/eu-west-1']);
    });

    it('--all across two regions reads each stack through its own region', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: 'StackB', region: 'eu-west-1' },
      ]);
      mockGetState.mockImplementation(async (name: string, region: string) => {
        const st = makeState({
          [`Q${name}`]: makeResource({ physicalId: name, resourceType: 'AWS::SQS::Queue', properties: {} }),
        });
        return { ...st, state: { ...st.state, stackName: name, region } };
      });
      const readRegions: string[] = [];
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => {
          readRegions.push(`${awsScope.providerRegion}/${awsScope.region}`);
          return {};
        },
      });

      await runDrift(['--all', '--region', 'us-east-1']);

      expect(readRegions).toEqual(['us-east-1/us-east-1', 'eu-west-1/eu-west-1']);
    });

    it('--revert refuses it by name, calls no update, and exits 2', async () => {
      stageDeleted();
      const update = vi.fn(async () => ({ physicalId: 'x', wasReplaced: false }));
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
        update,
      });

      await runDrift(['TestStack', '--revert', '--yes']);

      expect(update).not.toHaveBeenCalled();
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT reverted');
      expect(warned()).toContain('it cannot recreate one');
      expect(warned()).toContain('remove it from the CDK app and deploy, then restore it');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--accept refuses it by name, writes no state, and exits 2', async () => {
      stageDeleted();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
      });

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT accepted');
      expect(warned()).toContain('no AWS-current value to write to state');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--accept --dry-run prints the refusal and exits 0', async () => {
      stageDeleted();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
      });

      const { error } = await runDrift(['TestStack', '--accept', '--dry-run']);

      expect(error).toBeUndefined();
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT accepted');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--revert --dry-run prints the refusal and exits 0', async () => {
      stageDeleted();
      const update = vi.fn();
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => RESOURCE_NOT_FOUND,
        update,
      });

      const { error } = await runDrift(['TestStack', '--revert', '--dry-run']);

      expect(error).toBeUndefined();
      expect(update).not.toHaveBeenCalled();
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT reverted');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--accept still accepts the drifted sibling, then exits 2 for the deleted one', async () => {
      stageDeleted({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND }
          : { readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }) }
      );

      await runDrift(['TestStack', '--accept', '--yes']);

      expect(mockSaveState).toHaveBeenCalledTimes(1);
      const saved = mockSaveState.mock.calls[0]![2];
      expect(saved.resources['Bucket1']?.observedProperties).toEqual({
        VersioningConfiguration: { Status: 'Suspended' },
      });
      // The deleted resource's record is kept as it was.
      expect(saved.resources['Queue1']?.properties).toEqual({ QueueName: 'queue-1' });
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT accepted');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--revert over a deleted and an unreadable resource keeps the re-run pointer, says exit 1, and exits 2', async () => {
      stageDeleted({
        Bucket1: makeResource({ physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {} }),
      });
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND }
          : {
              readCurrentState: async () => {
                throw new Error('throttled');
              },
            }
      );
      infoSpy.mockClear();

      await runDrift(['TestStack', '--revert', '--yes']);

      const info = infoSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(info).toContain('Comparison INCOMPLETE');
      expect(info).toContain("Re-run 'cdkd drift' without --revert to see which resources and why");
      expect(info).toContain('that run exits 1');
      expect(info).not.toContain('exits 2 while');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('reads a stack in another region through that region, so its live resources never read as deleted', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'eu-west-1' }]);
      mockGetState.mockResolvedValueOnce({
        ...makeState({
          Queue1: makeResource({
            physicalId: 'q',
            resourceType: 'AWS::SQS::Queue',
            properties: { QueueName: 'q' },
          }),
        }),
      });
      const readRegions: Array<string | undefined> = [];
      // Simulates AWS: the queue exists in eu-west-1 only.
      mockRegistryGetProvider.mockReturnValue({
        // The provider's clients come from where its registry was BUILT; a
        // lazily-built client from where the call RUNS. Both must be eu-west-1.
        readCurrentState: async () => {
          readRegions.push(`${awsScope.providerRegion}/${awsScope.region}`);
          return awsScope.region === 'eu-west-1' && awsScope.providerRegion === 'eu-west-1'
            ? { QueueName: 'q' }
            : RESOURCE_NOT_FOUND;
        },
      });

      const { output, error } = await runDrift(['TestStack', '--region', 'us-east-1']);

      expect(readRegions).toEqual(['eu-west-1/eu-west-1']);
      expect(output).not.toContain('DELETED');
      expect(error).toBeUndefined();
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('writes a --revert for a stack in another region through that region, never the command one', async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'eu-west-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { VersioningConfiguration: { Status: 'Enabled' } },
          }),
        })
      );
      const writeRegions: Array<string | undefined> = [];
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
        update: vi.fn(async () => {
          writeRegions.push(`${awsScope.providerRegion}/${awsScope.region}`);
          return { physicalId: 'b', wasReplaced: false };
        }),
      });

      await runDrift(['TestStack', '--region', 'us-east-1', '--revert', '--yes']);

      // An upsert through the us-east-1 clients would create an untracked
      // twin there and leave the eu-west-1 resource drifted.
      expect(writeRegions).toEqual(['eu-west-1/eu-west-1']);
    });

    it('a declined --revert prompt exits 0, not 2, with a deleted resource in the stack', async () => {
      stageDeleted({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      const update = vi.fn(async () => ({ physicalId: 'b', wasReplaced: false }));
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND, update }
          : {
              readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
              update,
            }
      );
      confirmOverride.answer = false;
      try {
        const { error } = await runDrift(['TestStack', '--revert']);
        expect(error).toBeUndefined();
      } finally {
        confirmOverride.answer = undefined;
      }
      expect(update).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--revert whose own update fails still names the deleted count in its final error', async () => {
      stageDeleted({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND }
          : {
              readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
              update: vi.fn(async () => {
                throw new Error('update blew up');
              }),
            }
      );
      errorSpy.mockClear();

      await runDrift(['TestStack', '--revert', '--yes']);

      const failure = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(failure).toContain('Revert completed with');
      expect(failure).toContain('1 resource(s) deleted outside cdkd were not reverted');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('a declined --accept prompt exits 0 with a deleted resource in the stack', async () => {
      stageDeleted({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND }
          : { readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }) }
      );
      confirmOverride.answer = false;
      try {
        const { error } = await runDrift(['TestStack', '--accept']);
        expect(error).toBeUndefined();
      } finally {
        confirmOverride.answer = undefined;
      }
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('deleted-only plus incomplete under --dry-run prints both and exits 0', async () => {
      stageDeleted({
        Bucket1: makeResource({ physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {} }),
      });
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND }
          : {
              readCurrentState: async () => {
                throw new Error('throttled');
              },
            }
      );
      infoSpy.mockClear();

      const { error } = await runDrift(['TestStack', '--revert', '--dry-run']);

      expect(error).toBeUndefined();
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT reverted');
      expect(infoSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Comparison INCOMPLETE');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('across two stacks: one deleted resource makes the run exit 1; each stack keeps its own heading', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: 'StackB', region: 'us-east-1' },
      ]);
      const stateA = makeState({
        Queue1: makeResource({ physicalId: 'qa', resourceType: 'AWS::SQS::Queue', properties: {} }),
      });
      const stateB = makeState({
        Queue2: makeResource({
          physicalId: 'qb',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'qb' },
        }),
      });
      mockGetState.mockImplementation(async (name: string) =>
        name === 'StackA'
          ? { ...stateA, state: { ...stateA.state, stackName: 'StackA' } }
          : { ...stateB, state: { ...stateB.state, stackName: 'StackB' } }
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async (physicalId: string) =>
          physicalId === 'qa' ? RESOURCE_NOT_FOUND : { QueueName: 'qb' },
      });

      const { output } = await runDrift(['--all']);

      expect(output).toContain('StackA (us-east-1): drift detected on 1 resource');
      expect(output).toContain('✓ StackB (us-east-1): no drift detected');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('across two stacks under --accept: the refusal count sums both stacks', async () => {
      mockListStacks.mockResolvedValueOnce([
        { stackName: 'StackA', region: 'us-east-1' },
        { stackName: 'StackB', region: 'us-east-1' },
      ]);
      mockGetState.mockImplementation(async (name: string) => {
        const st = makeState({
          [`Q${name}`]: makeResource({ physicalId: name, resourceType: 'AWS::SQS::Queue', properties: {} }),
        });
        return { ...st, state: { ...st.state, stackName: name } };
      });
      mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => RESOURCE_NOT_FOUND });
      errorSpy.mockClear();

      await runDrift(['--all', '--accept', '--yes']);

      expect(warned()).toContain('QStackA (AWS::SQS::Queue): NOT accepted');
      expect(warned()).toContain('QStackB (AWS::SQS::Queue): NOT accepted');
      expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        '2 resource(s) deleted outside cdkd were not accepted'
      );
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(2);
    });

    it('--revert still reverts the drifted sibling, then exits 2 for the deleted one', async () => {
      stageDeleted({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { VersioningConfiguration: { Status: 'Enabled' } },
        }),
      });
      const update = vi.fn(async () => ({ physicalId: 'b', wasReplaced: false }));
      mockRegistryGetProvider.mockImplementation((type: string) =>
        type === 'AWS::SQS::Queue'
          ? { readCurrentState: async () => RESOURCE_NOT_FOUND, update }
          : {
              readCurrentState: async () => ({ VersioningConfiguration: { Status: 'Suspended' } }),
              update,
            }
      );

      const { output } = await runDrift(['TestStack', '--revert', '--yes']);

      expect(output).toContain('drift detected on 2 resources');
      expect(update).toHaveBeenCalledTimes(1);
      expect((update.mock.calls[0] as unknown[])[0]).toBe('Bucket1');
      expect(warned()).toContain('Queue1 (AWS::SQS::Queue): NOT reverted');
      expect(exitSpy).toHaveBeenCalledWith(2);
    });
  });
});

describe('buildRevertNewProperties (pure helper)', () => {
  it('top-level scalar drift: AWS-current base + desired overlay on drifted key', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    const desired = {
      VisibilityTimeout: 30,
      DelaySeconds: 0,
      RedrivePolicy: {}, // always-emit placeholder
    };
    const aws = {
      VisibilityTimeout: 130,
      DelaySeconds: 0,
      RedrivePolicy: {},
    };
    const drifts = [
      { path: 'VisibilityTimeout', stateValue: 30, awsValue: 130 },
    ];
    // Non-drifted keys carry their AWS-current values (so a diff-based
    // update sees newVal === oldVal and is a no-op for them).
    expect(buildRevertNewProperties(drifts, desired, aws)).toEqual({
      VisibilityTimeout: 30,
      DelaySeconds: 0,
      RedrivePolicy: {},
    });
  });

  it('nested drift path: replaces the full top-level subtree from desired', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    // S3 PutBucketVersioning takes the full VersioningConfiguration
    // sub-shape. The top-level key gets replaced by desired's whole
    // subtree.
    const desired = {
      BucketName: 'b',
      VersioningConfiguration: { Status: 'Enabled', MfaDelete: 'Disabled' },
      Tags: [{ Key: 'k', Value: 'v' }],
    };
    const aws = {
      BucketName: 'b',
      VersioningConfiguration: { Status: 'Suspended', MfaDelete: 'Disabled' },
      Tags: [{ Key: 'k', Value: 'v' }],
    };
    const drifts = [
      {
        path: 'VersioningConfiguration.Status',
        stateValue: 'Enabled',
        awsValue: 'Suspended',
      },
    ];
    expect(buildRevertNewProperties(drifts, desired, aws)).toEqual({
      BucketName: 'b',
      VersioningConfiguration: { Status: 'Enabled', MfaDelete: 'Disabled' },
      Tags: [{ Key: 'k', Value: 'v' }],
    });
  });

  it('multiple drifts on the same top-level key: subtree replaced once', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    const desired = {
      VersioningConfiguration: { Status: 'Enabled', MfaDelete: 'Enabled' },
    };
    const aws = {
      VersioningConfiguration: { Status: 'Suspended', MfaDelete: 'Disabled' },
    };
    const drifts = [
      {
        path: 'VersioningConfiguration.Status',
        stateValue: 'Enabled',
        awsValue: 'Suspended',
      },
      {
        path: 'VersioningConfiguration.MfaDelete',
        stateValue: 'Enabled',
        awsValue: 'Disabled',
      },
    ];
    expect(buildRevertNewProperties(drifts, desired, aws)).toEqual({
      VersioningConfiguration: { Status: 'Enabled', MfaDelete: 'Enabled' },
    });
  });

  it('multiple drifts on different top-level keys: each subtree replaced', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    const desired = {
      Description: 'wanted',
      MaxSessionDuration: 3600,
      ManagedPolicyArns: ['arn:aws:iam::aws:policy/Foo'],
      Path: '/',
    };
    const aws = {
      Description: 'hacked',
      MaxSessionDuration: 7200,
      ManagedPolicyArns: [],
      Path: '/',
    };
    const drifts = [
      { path: 'Description', stateValue: 'wanted', awsValue: 'hacked' },
      { path: 'MaxSessionDuration', stateValue: 3600, awsValue: 7200 },
      { path: 'ManagedPolicyArns', stateValue: ['arn:aws:iam::aws:policy/Foo'], awsValue: [] },
    ];
    expect(buildRevertNewProperties(drifts, desired, aws)).toEqual({
      Description: 'wanted',
      MaxSessionDuration: 3600,
      ManagedPolicyArns: ['arn:aws:iam::aws:policy/Foo'],
      Path: '/',
    });
  });

  it('drifted key absent from desired: AWS-current value retained (defensive)', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    const desired = { OnlyKey: 1 };
    const aws = { OnlyKey: 1, GoneKey: 'aws-side' };
    const drifts = [{ path: 'GoneKey', stateValue: 'x', awsValue: 'aws-side' }];
    // Defensive — drift was computed against desired, so this case
    // shouldn't happen. Fall through to AWS-current value (which is
    // already in `result` from the spread).
    expect(buildRevertNewProperties(drifts, desired, aws)).toEqual({
      OnlyKey: 1,
      GoneKey: 'aws-side',
    });
  });

  it('empty drift list: returns the AWS-current snapshot unchanged', async () => {
    const { buildRevertNewProperties } = await import(
      '../../../src/cli/commands/drift.js'
    );
    const aws = { Anything: 1 };
    expect(buildRevertNewProperties([], { Anything: 1 }, aws)).toEqual({
      Anything: 1,
    });
  });
});

describe('cdkd drift --revert (placeholder isolation regression)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  // This block's own defaults. It used to run on the ones the `cdkd drift`
  // suite above left set, which `mockReset` now wipes before each test.
  beforeEach(() => {
    mockVerifyBucketExists.mockResolvedValue(undefined);
    mockSaveState.mockResolvedValue('"etag-2"');
    mockAcquireLock.mockResolvedValue(true);
    mockReleaseLock.mockResolvedValue(undefined);
    mockRegistryShouldSkip.mockReturnValue(false);
    mockCcReadCurrentState.mockResolvedValue(undefined);
    mockReadOnlyPropertyPaths.mockResolvedValue(undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('passes AWS-current values for non-drifted keys (does not silently clear them on diff-based providers)', async () => {
    // Regression covering the audit finding: SNS / IAM Role / ELBv2
    // diff `JSON.stringify(newVal) !== JSON.stringify(oldVal)` and
    // treat `newVal === undefined` as "clear K on AWS". A
    // drifted-only partial would silently wipe non-drifted attrs.
    // The "AWS-current base + desired overlay" strategy keeps
    // newVal === oldVal for non-drifted keys.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        T1: makeResource({
          physicalId: 'arn:aws:sns:us-east-1:0:t',
          resourceType: 'AWS::SNS::Topic',
          properties: { DisplayName: 'wanted' },
          observedProperties: {
            DisplayName: 'wanted',
            KmsMasterKeyId: 'alias/aws/sns',
            ContentBasedDeduplication: false,
          },
        }),
      })
    );
    const updateMock = vi.fn<
      (
        logicalId: string,
        physicalId: string,
        resourceType: string,
        newProperties: Record<string, unknown>,
        previousProperties: Record<string, unknown>
      ) => Promise<{ physicalId: string; wasReplaced: boolean }>
    >(async () => ({
      physicalId: 'arn:aws:sns:us-east-1:0:t',
      wasReplaced: false,
    }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({
        DisplayName: 'hacked',
        KmsMasterKeyId: 'alias/aws/sns',
        ContentBasedDeduplication: false,
      }),
      update: updateMock,
    });

    const { error } = await runDrift(['TestStack', '--revert', '--yes']);

    expect(error).toBeUndefined();
    expect(updateMock).toHaveBeenCalledTimes(1);
    const newProps = updateMock.mock.calls[0]![3];
    // Drifted: DisplayName overlaid from desired.
    expect(newProps).toMatchObject({ DisplayName: 'wanted' });
    // Non-drifted: AWS-current values preserved (so a diff-based
    // update sees newVal === oldVal and emits no SetTopicAttributes
    // call for them).
    expect(newProps).toMatchObject({
      KmsMasterKeyId: 'alias/aws/sns',
      ContentBasedDeduplication: false,
    });
  });
});

describe('findRevertUnbaselinedAwsKeys (pure helper, issue #1478)', () => {
  const load = async () =>
    (await import('../../../src/cli/commands/drift.js')).findRevertUnbaselinedAwsKeys;

  it('reports an AWS-authored sub-key the raw template does not declare', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // The motivating case: a Glue Iceberg table. AWS writes `table_type` /
    // `metadata_location` into Parameters; the template declares neither, so
    // reverting the drifted `Parameters` subtree wholesale wipes them.
    const desired = { Parameters: { classification: 'parquet' } };
    const aws = {
      Parameters: {
        classification: 'json',
        table_type: 'ICEBERG',
        metadata_location: 's3://bucket/metadata/00000.json',
      },
    };
    const drifts = [
      { path: 'Parameters.classification', stateValue: 'parquet', awsValue: 'json' },
    ];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([
      'Parameters.metadata_location',
      'Parameters.table_type',
    ]);
  });

  it('does NOT report a key present on both sides with a different value', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // That is the drift the user explicitly asked to revert, not a silent
    // loss — warning about it would make the warning meaningless.
    const desired = { Parameters: { classification: 'parquet' } };
    const aws = { Parameters: { classification: 'json' } };
    const drifts = [
      { path: 'Parameters.classification', stateValue: 'parquet', awsValue: 'json' },
    ];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('ignores AWS-authored keys under a NON-drifted top-level key', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // `buildRevertNewProperties` only overwrites drifted top-level keys, so
    // nothing under an undrifted one is at risk. Reporting it would be a
    // false alarm on essentially every revert.
    const desired = { Parameters: { classification: 'parquet' }, Description: 'd' };
    const aws = {
      Parameters: { classification: 'json' },
      Description: 'd',
      StorageDescriptor: { SerdeInfo: { aws_authored: 'x' } },
    };
    const drifts = [
      { path: 'Parameters.classification', stateValue: 'parquet', awsValue: 'json' },
    ];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('ignores a drifted top-level key the desired side does not declare at all', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // `buildRevertNewProperties` leaves the AWS-current value in place when
    // the key is absent from desired, so nothing is dropped.
    const desired = { Description: 'd' };
    const aws = { Description: 'd', Parameters: { table_type: 'ICEBERG' } };
    const drifts = [{ path: 'Parameters', stateValue: undefined, awsValue: {} }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('recurses through nested objects', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    const desired = { StorageDescriptor: { SerdeInfo: { Name: 'n' } } };
    const aws = {
      StorageDescriptor: {
        SerdeInfo: { Name: 'n2', SerializationLibrary: 'org.apache.iceberg' },
        Compressed: false,
      },
    };
    const drifts = [
      { path: 'StorageDescriptor.SerdeInfo.Name', stateValue: 'n', awsValue: 'n2' },
    ];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([
      'StorageDescriptor.Compressed',
      'StorageDescriptor.SerdeInfo.SerializationLibrary',
    ]);
  });

  it('reports the containing path when desired has no object where AWS does', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    const desired = { Parameters: { nested: undefined } } as Record<string, unknown>;
    const aws = { Parameters: { nested: { table_type: 'ICEBERG' } } };
    const drifts = [{ path: 'Parameters.nested', stateValue: undefined, awsValue: {} }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual(['Parameters.nested']);
  });

  it('compares a POSITIONAL array wholesale, never element-wise', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // The drift comparator's paths never carry an array index, so an
    // element-wise walk here would report positions the rest of the revert
    // path cannot reason about. Only a KEYED list (below) is walked, because
    // its entries have identities rather than positions.
    const desired = { SubnetIds: ['subnet-a'] };
    const aws = { SubnetIds: ['subnet-a', 'subnet-b'] };
    const drifts = [{ path: 'SubnetIds', stateValue: [], awsValue: [] }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('does NOT report a SERVICE-authored tag the revert preserves', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // `mergeTagListForRevert` (issue #1501) keeps `aws:`-prefixed /
    // AmazonECSManaged entries, so they are not dropped and warning about
    // them would be a false alarm. This case predates the keyed-list walk and
    // must keep returning [] now that tag lists ARE walked.
    const desired = { Tags: [{ Key: 'a', Value: '1' }] };
    const aws = {
      Tags: [
        { Key: 'a', Value: '1' },
        { Key: 'aws:authored', Value: 'x' },
        { Key: 'AmazonECSManaged', Value: 'true' },
      ],
    };
    const drifts = [{ path: 'Tags', stateValue: [], awsValue: [] }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('DOES report an ordinary console-added tag, which the revert strips', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // The other half of #1501: a non-service tag IS stripped by the revert,
    // so the plan should say so.
    const desired = { Tags: [{ Key: 'a', Value: '1' }] };
    const aws = { Tags: [{ Key: 'a', Value: '1' }, { Key: 'owner', Value: 'alice' }] };
    const drifts = [{ path: 'Tags', stateValue: [], awsValue: [] }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual(['Tags[owner]']);
  });

  it('reports every AWS-only entry of a KEYED attribute list (issue #1626)', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // The motivating case. `readCurrentState` returns ELBv2's FULL attribute
    // set, so against a template declaring one key every other entry lands on
    // the provider's removal path — and before this walk the plan warned about
    // NONE of them, because the list is an array.
    const desired = {
      LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '120' }],
    };
    const aws = {
      LoadBalancerAttributes: [
        { Key: 'idle_timeout.timeout_seconds', Value: '60' },
        { Key: 'deletion_protection.enabled', Value: 'false' },
        { Key: 'routing.http2.enabled', Value: 'true' },
      ],
    };
    const drifts = [
      { path: 'LoadBalancerAttributes', stateValue: [], awsValue: [] },
    ];
    // Bracket form, because an attribute key contains dots of its own and a
    // dotted path would be ambiguous with a nested object.
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([
      'LoadBalancerAttributes[deletion_protection.enabled]',
      'LoadBalancerAttributes[routing.http2.enabled]',
    ]);
  });

  it('enumerates every AWS entry against an EMPTY desired list (issue #1626)', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    // This inverts the pre-#1626 contract, deliberately. `[]` carries no
    // identities, so the old walk fell to the whole-list arm — which only
    // reports when the desired side is `undefined`, so an empty list reported
    // NOTHING at all.
    //
    // That is now wrong for the only caller this helper has: it is invoked
    // exclusively when `observedProperties` is absent, and on that baseline
    // `mergeUntemplatedValue` PRESERVES every entry of an empty-baseline list
    // (the #1501 regression arm). Reporting nothing would leave the plan
    // silently under-claiming what survives, which is the one direction the
    // correspondence fence exists to forbid.
    const desired = { LoadBalancerAttributes: [] };
    const aws = { LoadBalancerAttributes: [{ Key: 'deletion_protection.enabled', Value: 'x' }] };
    const drifts = [{ path: 'LoadBalancerAttributes', stateValue: [], awsValue: [] }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([
      'LoadBalancerAttributes[deletion_protection.enabled]',
    ]);
  });

  it('does not treat a list of plain objects without Key as keyed', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    const desired = { Rules: [{ Name: 'a' }] };
    const aws = { Rules: [{ Name: 'a' }, { Name: 'b' }] };
    const drifts = [{ path: 'Rules', stateValue: [], awsValue: [] }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });

  it('returns nothing when AWS authored nothing extra', async () => {
    const findRevertUnbaselinedAwsKeys = await load();
    const desired = { Parameters: { a: '1', b: '2' } };
    const aws = { Parameters: { a: '9', b: '2' } };
    const drifts = [{ path: 'Parameters.a', stateValue: '1', awsValue: '9' }];
    expect(findRevertUnbaselinedAwsKeys(drifts, desired, aws)).toEqual([]);
  });
});

describe('tag-list revert preserves SERVICE-authored tags (pure helpers, issue #1501)', () => {
  const loadDrift = async () => await import('../../../src/cli/commands/drift.js');

  // The live case: ECS attaches `AmazonECSManaged` to an ASG when a capacity
  // provider binds it, and managed scaling breaks without it. `Tags` is
  // template-DECLARED (every CDK ASG carries at least `Name`), so the #1498
  // undeclared-and-captured-empty carve-out does not apply, and the tag list is
  // an array, which the #1478 walk compares wholesale.
  const baseline = [{ Key: 'Name', Value: 'my-asg' }];
  const awsCurrent = [
    { Key: 'Name', Value: 'renamed-in-console' },
    { Key: 'AmazonECSManaged', Value: 'true' },
  ];
  const drifts = [{ path: 'Tags', stateValue: baseline, awsValue: awsCurrent }];

  it('keeps the service-authored tag while reverting the changed one', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const result = buildRevertNewProperties(drifts, { Tags: baseline }, { Tags: awsCurrent });

    expect(result['Tags']).toEqual([
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'AmazonECSManaged', Value: 'true' },
    ]);
  });

  // THE BOUND, and the reason this is the issue's option 2 rather than option 1.
  // A blanket "preserve every AWS-only tag" was implemented first and FAILED the
  // `drift-revert` integ, whose fixture injects an `IntegInjected` tag and
  // requires --revert to strip it. Removing a user/console-added tag is an
  // established contract with a test behind it; only the service-managed
  // carve-out is new.
  it('still STRIPS an ordinary console-added tag, as revert always has', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const injected = [
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'IntegInjected', Value: 'yes' },
    ];
    const result = buildRevertNewProperties(
      [{ path: 'Tags', stateValue: baseline, awsValue: injected }],
      { Tags: baseline },
      { Tags: injected }
    );

    expect(result['Tags']).toEqual([{ Key: 'Name', Value: 'my-asg' }]);
  });

  it('preserves an `aws:`-prefixed reserved key, which cdkd can never have authored', async () => {
    const { mergeTagListForRevert } = await loadDrift();

    expect(
      mergeTagListForRevert(baseline, [
        { Key: 'Name', Value: 'my-asg' },
        { Key: 'aws:cloudformation:stack-name', Value: 'legacy' },
        { Key: 'HandAdded', Value: '1' },
      ])
    ).toEqual([
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'aws:cloudformation:stack-name', Value: 'legacy' },
    ]);
  });

  it('re-adds a baseline tag AWS lost', async () => {
    const { mergeTagListForRevert } = await loadDrift();

    expect(
      mergeTagListForRevert(
        [
          { Key: 'Name', Value: 'my-asg' },
          { Key: 'Env', Value: 'prod' },
        ],
        [{ Key: 'Name', Value: 'my-asg' }]
      )
    ).toEqual([
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'Env', Value: 'prod' },
    ]);
  });

  it('the baseline VALUE wins for a tag both sides carry', async () => {
    const { mergeTagListForRevert } = await loadDrift();

    expect(
      mergeTagListForRevert([{ Key: 'Env', Value: 'prod' }], [{ Key: 'Env', Value: 'dev' }])
    ).toEqual([{ Key: 'Env', Value: 'prod' }]);
  });

  it('a baseline entry for a service tag still wins, so a real revert of it works', async () => {
    const { mergeTagListForRevert } = await loadDrift();

    expect(
      mergeTagListForRevert(
        [{ Key: 'AmazonECSManaged', Value: 'true' }],
        [{ Key: 'AmazonECSManaged', Value: 'tampered' }]
      )
    ).toEqual([{ Key: 'AmazonECSManaged', Value: 'true' }]);
  });

  it('a non-tag list still reverts WHOLESALE, so the merge cannot leak into other keys', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const desired = { SecurityGroups: ['sg-1'] };
    const aws = { SecurityGroups: ['sg-1', 'sg-added-in-console'] };
    const result = buildRevertNewProperties(
      [{ path: 'SecurityGroups', stateValue: desired.SecurityGroups, awsValue: aws.SecurityGroups }],
      desired,
      aws
    );

    expect(result['SecurityGroups']).toEqual(['sg-1']);
  });

  // Corrected after review: the first version of this test pinned "an EMPTY
  // baseline reverts wholesale" as intended, which strips `AmazonECSManaged` —
  // the exact failure this carve-out exists to prevent. There IS something to
  // diff against (the AWS side), and a template that DECLARES `Tags` with a
  // condition-collapsed empty list reaches exactly this path. The commoner
  // UNDECLARED + captured-empty shape never gets here: #1498 ignores the key.
  it('an EMPTY baseline tag list still preserves the service tag', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const result = buildRevertNewProperties(
      [{ path: 'Tags', stateValue: [], awsValue: awsCurrent }],
      { Tags: [] },
      { Tags: awsCurrent }
    );

    expect(result['Tags']).toEqual([{ Key: 'AmazonECSManaged', Value: 'true' }]);
  });

  it('an EMPTY baseline still strips an ordinary tag, so the carve-out stays narrow', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const result = buildRevertNewProperties(
      [{ path: 'Tags', stateValue: [], awsValue: [{ Key: 'HandAdded', Value: '1' }] }],
      { Tags: [] },
      { Tags: [{ Key: 'HandAdded', Value: '1' }] }
    );

    expect(result['Tags']).toEqual([]);
  });

  // The shape `[{ Key, Value }]` is NOT tag-exclusive at top level:
  // `LoadBalancerAttributes`, `TargetGroupAttributes` and SSM
  // `Association.Targets` all match it. Borrowing the sort heuristic for a
  // WRITE decision needs the name gate — a sort false positive is harmless,
  // an append is not.
  it('does not touch a non-Tags property that happens to have the same shape', async () => {
    const { buildRevertNewProperties } = await loadDrift();

    const desired = { LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }] };
    const aws = {
      LoadBalancerAttributes: [
        { Key: 'idle_timeout.timeout_seconds', Value: '4000' },
        { Key: 'aws:something', Value: 'x' },
      ],
    };
    const result = buildRevertNewProperties(
      [
        {
          path: 'LoadBalancerAttributes',
          stateValue: desired.LoadBalancerAttributes,
          awsValue: aws.LoadBalancerAttributes,
        },
      ],
      desired,
      aws
    );

    expect(result['LoadBalancerAttributes']).toEqual([
      { Key: 'idle_timeout.timeout_seconds', Value: '60' },
    ]);
  });

  it('preserves a duplicate AWS key only once, so merge and plan agree', async () => {
    const { mergeTagListForRevert, findRevertPreservedTagKeys } = await loadDrift();

    const dupes = [
      { Key: 'AmazonECSManaged', Value: 'true' },
      { Key: 'AmazonECSManaged', Value: 'true' },
    ];
    expect(mergeTagListForRevert(baseline, dupes)).toEqual([
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'AmazonECSManaged', Value: 'true' },
    ]);
    expect(
      findRevertPreservedTagKeys(
        [{ path: 'Tags', stateValue: baseline, awsValue: dupes }],
        { Tags: baseline },
        { Tags: dupes }
      )
    ).toEqual(['Tags.AmazonECSManaged']);
  });

  it('names every preserved service tag so the plan can surface it before the prompt', async () => {
    const { findRevertPreservedTagKeys } = await loadDrift();

    expect(findRevertPreservedTagKeys(drifts, { Tags: baseline }, { Tags: awsCurrent })).toEqual([
      'Tags.AmazonECSManaged',
    ]);
  });

  it('does NOT name an ordinary AWS-only tag, which the revert removes anyway', async () => {
    const { findRevertPreservedTagKeys } = await loadDrift();

    const injected = [
      { Key: 'Name', Value: 'my-asg' },
      { Key: 'IntegInjected', Value: 'yes' },
    ];
    expect(
      findRevertPreservedTagKeys(
        [{ path: 'Tags', stateValue: baseline, awsValue: injected }],
        { Tags: baseline },
        { Tags: injected }
      )
    ).toEqual([]);
  });

  it('reports nothing for a non-drifted tag list, since revert never touches it', async () => {
    const { findRevertPreservedTagKeys } = await loadDrift();

    expect(
      findRevertPreservedTagKeys(
        [{ path: 'MinSize', stateValue: 1, awsValue: 2 }],
        { Tags: baseline, MinSize: 1 },
        { Tags: awsCurrent, MinSize: 2 }
      )
    ).toEqual([]);
  });
});

describe('buildRevertNewProperties preserveUntemplated (issue #1626 items 2 + 3)', () => {
  const load = async () =>
    (await import('../../../src/cli/commands/drift.js')).buildRevertNewProperties;
  const drifted = (path: string): Array<{ path: string; stateValue: unknown; awsValue: unknown }> => [
    { path, stateValue: 'x', awsValue: 'y' },
  ];

  it('keeps the untemplated entries of a KEYED list while still reverting the templated one', async () => {
    const buildRevertNewProperties = await load();
    // The motivating shape: ELBv2 `LoadBalancerAttributes`. `readCurrentState`
    // emits every attribute AWS reports; the template declares one.
    const desired = {
      LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }],
    };
    const aws = {
      LoadBalancerAttributes: [
        { Key: 'idle_timeout.timeout_seconds', Value: '90' },
        { Key: 'deletion_protection.enabled', Value: 'true' },
        { Key: 'routing.http2.enabled', Value: 'false' },
      ],
    };
    expect(
      buildRevertNewProperties(drifted('LoadBalancerAttributes'), desired, aws, {
        preserveUntemplated: true,
      })
    ).toEqual({
      LoadBalancerAttributes: [
        // reverted to the baseline value
        { Key: 'idle_timeout.timeout_seconds', Value: '60' },
        // untemplated -> preserved at the AWS-current value
        { Key: 'deletion_protection.enabled', Value: 'true' },
        { Key: 'routing.http2.enabled', Value: 'false' },
      ],
    });
  });

  it('preserves an untemplated key at a NON-default value (item 2)', async () => {
    const buildRevertNewProperties = await load();
    // PR #1624's per-provider skip only covers a key sitting at its DOCUMENTED
    // DEFAULT. The one it cannot skip is an untemplated attribute someone
    // changed in the console; that is the residual write this closes.
    const desired = { LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }] };
    const aws = {
      LoadBalancerAttributes: [
        { Key: 'idle_timeout.timeout_seconds', Value: '60' },
        { Key: 'deletion_protection.enabled', Value: 'true' },
      ],
    };
    const out = buildRevertNewProperties(drifted('LoadBalancerAttributes'), desired, aws, {
      preserveUntemplated: true,
    }) as { LoadBalancerAttributes: Array<{ Key: string; Value: string }> };
    expect(out.LoadBalancerAttributes).toContainEqual({
      Key: 'deletion_protection.enabled',
      Value: 'true',
    });
  });

  it('preserves an untemplated NESTED object key while reverting the templated sibling', async () => {
    const buildRevertNewProperties = await load();
    const desired = { Parameters: { classification: 'parquet' } };
    const aws = {
      Parameters: {
        classification: 'json',
        table_type: 'ICEBERG',
        metadata_location: 's3://bucket/metadata/00000.json',
      },
    };
    expect(
      buildRevertNewProperties(drifted('Parameters.classification'), desired, aws, {
        preserveUntemplated: true,
      })
    ).toEqual({
      Parameters: {
        classification: 'parquet',
        table_type: 'ICEBERG',
        metadata_location: 's3://bucket/metadata/00000.json',
      },
    });
  });

  it('re-adds a baseline key AWS no longer reports (the revert is still a revert)', async () => {
    const buildRevertNewProperties = await load();
    expect(
      buildRevertNewProperties(
        drifted('Parameters'),
        { Parameters: { kept: '1', lost: '2' } },
        { Parameters: { kept: '9', aws_only: '3' } },
        { preserveUntemplated: true }
      )
    ).toEqual({ Parameters: { kept: '1', aws_only: '3', lost: '2' } });
    // Same for a keyed list.
    expect(
      buildRevertNewProperties(
        drifted('Attrs'),
        { Attrs: [{ Key: 'a', Value: '1' }] },
        { Attrs: [{ Key: 'b', Value: '2' }] },
        { preserveUntemplated: true }
      )
    ).toEqual({
      Attrs: [
        { Key: 'b', Value: '2' },
        { Key: 'a', Value: '1' },
      ],
    });
  });

  it('takes a POSITIONAL array and a scalar from the baseline wholesale', async () => {
    const buildRevertNewProperties = await load();
    // The drift comparator compares these wholesale, so merging would invent a
    // value nothing else can reason about.
    expect(
      buildRevertNewProperties(
        [
          { path: 'SubnetIds', stateValue: 1, awsValue: 2 },
          { path: 'Scalar', stateValue: 1, awsValue: 2 },
        ],
        { SubnetIds: ['subnet-a'], Scalar: 'baseline' },
        { SubnetIds: ['subnet-a', 'subnet-b'], Scalar: 'drifted' },
        { preserveUntemplated: true }
      )
    ).toEqual({ SubnetIds: ['subnet-a'], Scalar: 'baseline' });
  });

  it('is OFF by default, so the observed-capture baseline still strips out-of-band additions', async () => {
    const buildRevertNewProperties = await load();
    // This is the behavior the `drift-revert` integ's injected-tag assertion
    // depends on.
    expect(
      buildRevertNewProperties(
        drifted('Attrs'),
        { Attrs: [{ Key: 'a', Value: '1' }] },
        {
          Attrs: [
            { Key: 'a', Value: '9' },
            { Key: 'console-added', Value: 'x' },
          ],
        }
      )
    ).toEqual({ Attrs: [{ Key: 'a', Value: '1' }] });
  });

  it('subsumes the #1501 tag carve-out rather than competing with it', async () => {
    const buildRevertNewProperties = await load();
    // preserveUntemplated keeps EVERY untemplated tag, which is a superset of
    // the service-authored-only carve-out.
    const out = buildRevertNewProperties(
      drifted('Tags'),
      { Tags: [{ Key: 'env', Value: 'prod' }] },
      {
        Tags: [
          { Key: 'env', Value: 'dev' },
          { Key: 'AmazonECSManaged', Value: 'true' },
          { Key: 'console-added', Value: 'x' },
        ],
      },
      { preserveUntemplated: true }
    ) as { Tags: Array<{ Key: string; Value: string }> };
    expect(out.Tags).toEqual([
      { Key: 'env', Value: 'prod' },
      { Key: 'AmazonECSManaged', Value: 'true' },
      { Key: 'console-added', Value: 'x' },
    ]);
  });

  it('keeps every AWS tag when the baseline list is DECLARED but EMPTY (#1501 regression)', async () => {
    const buildRevertNewProperties = await load();
    // `isKeyedList` requires a NON-empty array, so without the empty-array arm
    // this falls through to the wholesale branch and hands AWS `[]` — stripping
    // `AmazonECSManaged`, the exact loss the #1501 carve-out exists to prevent.
    // A condition-collapsed `Tags: []` is a real template shape, and on a
    // template-only baseline it is reachable.
    const out = buildRevertNewProperties(
      drifted('Tags'),
      { Tags: [] },
      {
        Tags: [
          { Key: 'AmazonECSManaged', Value: 'true' },
          { Key: 'console-added', Value: 'x' },
        ],
      },
      { preserveUntemplated: true }
    ) as { Tags: Array<{ Key: string }> };
    expect(out.Tags.map((e) => e.Key)).toEqual(['AmazonECSManaged', 'console-added']);
  });

  it('never emits a DUPLICATE key when AWS reports one twice', async () => {
    const buildRevertNewProperties = await load();
    // `mergeTagListForRevert` dedupes for the same reason: AWS can return the
    // same key twice, and PutBucketTagging / ModifyLoadBalancerAttributes
    // REJECT a duplicate. First occurrence wins.
    const out = buildRevertNewProperties(
      drifted('Tags'),
      { Tags: [{ Key: 'dup', Value: 'baseline' }] },
      {
        Tags: [
          { Key: 'dup', Value: 'aws-1' },
          { Key: 'dup', Value: 'aws-2' },
          { Key: 'other', Value: 'y' },
        ],
      },
      { preserveUntemplated: true }
    ) as { Tags: Array<{ Key: string; Value: string }> };
    expect(out.Tags).toEqual([
      { Key: 'dup', Value: 'baseline' },
      { Key: 'other', Value: 'y' },
    ]);
  });

  it('preserves every path findRevertUnbaselinedAwsKeys reports, plus the service tags it omits', async () => {
    const mod = await import('../../../src/cli/commands/drift.js');
    // The plan tells the user which AWS-authored paths are left untouched; the
    // merge is what makes that true. If the two walks disagree the plan lies,
    // so pin the correspondence rather than trusting two copies of the same
    // structural rules.
    const desired = {
      Parameters: { classification: 'parquet' },
      LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }],
      Positional: ['a'],
      Tags: [{ Key: 'env', Value: 'prod' }],
      // A DECLARED-but-EMPTY keyed list: the shape whose merge arm was added
      // as a #1501 regression fix, and which `collectMissingPaths` has to
      // mirror or the plan under-claims what the merge preserves.
      EmptyBaseline: [],
    };
    const aws = {
      Parameters: { classification: 'json', table_type: 'ICEBERG' },
      LoadBalancerAttributes: [
        { Key: 'idle_timeout.timeout_seconds', Value: '90' },
        { Key: 'deletion_protection.enabled', Value: 'true' },
      ],
      Positional: ['a', 'b'],
      Tags: [
        { Key: 'env', Value: 'dev' },
        { Key: 'console-added', Value: 'x' },
        { Key: 'AmazonECSManaged', Value: 'true' },
      ],
      EmptyBaseline: [{ Key: 'aws-authored', Value: '1' }],
    };
    const drifts = [
      { path: 'Parameters.classification', stateValue: 'parquet', awsValue: 'json' },
      { path: 'LoadBalancerAttributes', stateValue: 'x', awsValue: 'y' },
      { path: 'Positional', stateValue: ['a'], awsValue: ['a', 'b'] },
      { path: 'Tags', stateValue: 'x', awsValue: 'y' },
      { path: 'EmptyBaseline', stateValue: 'x', awsValue: 'y' },
    ];
    const reported = mod.findRevertUnbaselinedAwsKeys(drifts, desired, aws);

    const paths = (value: unknown, prefix: string, out: Set<string>): void => {
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((e) => typeof (e as { Key?: unknown })?.Key === 'string')
      ) {
        for (const e of value as Array<{ Key: string }>) out.add(`${prefix}[${e.Key}]`);
        return;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out.add(prefix ? `${prefix}.${k}` : k);
        paths(v, prefix ? `${prefix}.${k}` : k, out);
      }
    };
    const inAws = new Set<string>();
    const withoutFlag = new Set<string>();
    const withFlag = new Set<string>();
    paths(aws, '', inAws);
    paths(mod.buildRevertNewProperties(drifts, desired, aws), '', withoutFlag);
    paths(
      mod.buildRevertNewProperties(drifts, desired, aws, { preserveUntemplated: true }),
      '',
      withFlag
    );

    // Paths the flag RESCUES = paths present on the AWS side, dropped by the
    // default overlay, and kept by the merge.
    const rescued = [...inAws].filter((p) => !withoutFlag.has(p) && withFlag.has(p)).sort();

    // Every path the plan names as preserved IS rescued by the flag, and the
    // flag rescues nothing the plan failed to name — so the plan can neither
    // over-promise nor silently touch something.
    expect(rescued).toEqual(reported);
    expect(rescued).toEqual([
      'EmptyBaseline[aws-authored]',
      'LoadBalancerAttributes[deletion_protection.enabled]',
      'Parameters.table_type',
      'Tags[console-added]',
    ]);
    // `Tags[AmazonECSManaged]` is absent from BOTH lists, and that is the
    // #1501 carve-out being consistent rather than a gap: it is preserved on
    // the DEFAULT path too, so it is not something this flag rescues, and
    // `isServiceManagedTagKey` omits it from the plan because reporting it
    // would warn about a loss that cannot happen. Pin that it survives under
    // BOTH settings — the property that actually matters.
    expect(withoutFlag.has('Tags[AmazonECSManaged]')).toBe(true);
    expect(withFlag.has('Tags[AmazonECSManaged]')).toBe(true);
    // ...while an ORDINARY console-added tag is stripped by default and kept
    // only under the flag, which is the whole behavior change.
    expect(withoutFlag.has('Tags[console-added]')).toBe(false);
    expect(withFlag.has('Tags[console-added]')).toBe(true);
  });
});

describe('cdkd drift --revert untemplated-value contract (issue #1626)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Same reset set as the main suite. `mockReset()` (not `clearAllMocks`)
    // is load-bearing: `runRevertAgainst` primes with `mockResolvedValueOnce`,
    // and clearing only call RECORDS would leave the queue for the next test.
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockReadOnlyPropertyPaths.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const runRevertAgainst = async (
    resource: ResourceState,
    awsCurrent: Record<string, unknown>
  ): Promise<{
    calls: Array<[string, string, string, Record<string, unknown>, Record<string, unknown>]>;
    output: string;
  }> => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Lb: resource }));
    const updateMock = vi.fn(async () => ({ physicalId: 'phys-lb', wasReplaced: false }));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => awsCurrent,
      update: updateMock,
    });
    const { output } = await runDrift(['TestStack', '--revert', '--yes']);
    return {
      calls: updateMock.mock.calls as unknown as Array<
        [string, string, string, Record<string, unknown>, Record<string, unknown>]
      >,
      output,
    };
  };

  const LB_TEMPLATE = {
    LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }],
  };
  const LB_AWS = {
    LoadBalancerAttributes: [
      { Key: 'idle_timeout.timeout_seconds', Value: '90' },
      { Key: 'deletion_protection.enabled', Value: 'true' },
      { Key: 'routing.http2.enabled', Value: 'false' },
    ],
  };

  it('with NO observedProperties, MERGES the untemplated attributes into the sent bag', async () => {
    const { calls } = await runRevertAgainst(
      makeResource({
        physicalId: 'phys-lb',
        resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        properties: LB_TEMPLATE,
      }),
      LB_AWS
    );
    expect(calls).toHaveLength(1);
    const sent = calls[0]![3] as { LoadBalancerAttributes: Array<{ Key: string; Value: string }> };
    // The templated attribute is reverted...
    expect(sent.LoadBalancerAttributes).toContainEqual({
      Key: 'idle_timeout.timeout_seconds',
      Value: '60',
    });
    // ...and the two untemplated ones ride along at their AWS-current values,
    // so even a wholesale-replace provider cannot drop them.
    expect(sent.LoadBalancerAttributes).toContainEqual({
      Key: 'deletion_protection.enabled',
      Value: 'true',
    });
    expect(sent.LoadBalancerAttributes).toContainEqual({
      Key: 'routing.http2.enabled',
      Value: 'false',
    });
    // The previous side is still the FULL AWS snapshot — unchanged contract.
    expect(calls[0]![4]).toEqual(LB_AWS);
  });

  it('with observedProperties present, sends the baseline overlay unchanged', async () => {
    // The baseline is a deploy-time AWS snapshot, so a key AWS reports and the
    // baseline lacks WAS added out-of-band — removing it is the revert the user
    // asked for. This is the behavior the `drift-revert` integ depends on.
    const { calls } = await runRevertAgainst(
      makeResource({
        physicalId: 'phys-lb',
        resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        properties: LB_TEMPLATE,
        observedProperties: LB_TEMPLATE,
      }),
      LB_AWS
    );
    expect(calls).toHaveLength(1);
    const sent = calls[0]![3] as { LoadBalancerAttributes: Array<{ Key: string }> };
    expect(sent.LoadBalancerAttributes.map((e) => e.Key)).toEqual([
      'idle_timeout.timeout_seconds',
    ]);
  });

  it('the plan says the untemplated values are LEFT UNTOUCHED, not dropped', async () => {
    const { output } = await runRevertAgainst(
      makeResource({
        physicalId: 'phys-lb',
        resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
        properties: LB_TEMPLATE,
      }),
      LB_AWS
    );
    expect(output).toContain('LEAVES 2 AWS-authored values untouched');
    expect(output).toContain('LoadBalancerAttributes[deletion_protection.enabled]');
    expect(output).not.toContain('will DROP');
  });
});

describe('collectNarrowedTopLevelKeys (issue #1644)', () => {
  it('returns an empty delta when the provider delivered exactly what it was handed', () => {
    const sent = { A: 1, B: { c: [1, 2] } };
    expect(collectNarrowedTopLevelKeys(sent, { ...sent })).toEqual({});
  });

  it('reports a changed value', () => {
    expect(collectNarrowedTopLevelKeys({ A: 6 }, { A: 'tcp' })).toEqual({ A: 'tcp' });
  });

  it('reports a DROP as an explicit undefined the caller can turn into a delete', () => {
    const delta = collectNarrowedTopLevelKeys({ A: 1, B: 2 }, { A: 1 });
    expect('B' in delta).toBe(true);
    expect(delta['B']).toBeUndefined();
    expect(Object.keys(delta)).toEqual(['B']);
  });

  it('treats an explicitly-undefined delivered value as a DROP, same as an omitted key', () => {
    expect(collectNarrowedTopLevelKeys({ A: 1 }, { A: undefined })).toEqual({ A: undefined });
  });

  it('does NOT treat a null value present on both sides as a change', () => {
    expect(collectNarrowedTopLevelKeys({ A: null }, { A: null })).toEqual({});
  });

  it('reports a DROP of a null-valued key (the `?? null` conflation guard)', () => {
    const delta = collectNarrowedTopLevelKeys({ A: null }, {});
    expect('A' in delta).toBe(true);
    expect(delta['A']).toBeUndefined();
  });

  it('reports a key the provider ADDED', () => {
    expect(collectNarrowedTopLevelKeys({}, { A: 'added' })).toEqual({ A: 'added' });
  });

  it('ignores object key ORDER', () => {
    const delta = collectNarrowedTopLevelKeys(
      { A: { p: 1, q: [{ x: 1, y: 2 }] } },
      { A: { q: [{ y: 2, x: 1 }], p: 1 } }
    );
    expect(delta).toEqual({});
  });

  it('still reports a genuine nested change', () => {
    expect(collectNarrowedTopLevelKeys({ A: { p: 1 } }, { A: { p: 2 } })).toEqual({ A: { p: 2 } });
  });

  it('respects array ORDER (a reorder is a real change)', () => {
    expect(collectNarrowedTopLevelKeys({ A: [1, 2] }, { A: [2, 1] })).toEqual({ A: [2, 1] });
  });
});

/**
 * Issue [#3018](https://github.com/go-to-k/cdkd/issues/3018): a state record
 * whose SHAPE violates its declared types, reaching `cdkd drift`.
 *
 * `cdkd drift` chooses its remedy per MODE rather than per command: plain
 * `cdkd drift` cannot write and REPAIRS, while `--accept` / `--revert` reach
 * `saveState` and REFUSE. (`cdkd scrub` splits the same way on `--dry-run`, so
 * this is the second such flow rather than the only one; what differs is that
 * scrub's split is decidable at the site from its own write gate, while this
 * one is a flag pair the loader cannot see.)
 *
 * The write side is not symmetry for its own sake, and the two ways the
 * evidence is lost are DIFFERENT — a distinction worth keeping, because each
 * rules out one of the alternatives to refusing. Both write modes rebuild the
 * record as `{ ...report.state.resources }`, and for a bag hand-edited into a
 * LIST OF RESOURCE OBJECTS that spread launders rather than crashes: each
 * element carries a `resourceType`, so the walk finishes, the writer is
 * reached, and `{ ...[objA, objB] }` is `{'0': objA, '1': objB}` — persisted as
 * a well-formed-looking map of phantom rows. REPAIRING first and then saving
 * loses the evidence the other way: the repair replaces the bag with `{}`, so
 * the save writes a legitimate-looking empty stack. Refusing avoids both.
 *
 * No other shape reaches that spread, by either of two routes: a NON-EMPTY
 * string, or a list holding an unreadable element, throws in the walk; while
 * `null`, an absent bag, a number, a boolean, an empty string and an empty list
 * walk to zero entries and yield a silent empty report. For those the refusal
 * buys a named message rather than a prevented write, which is still the
 * difference between a remedy and a stack trace.
 */
describe('cdkd drift over a malformed state record (issue #3018)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    errorSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  /**
   * Every shape a hand-edited BAG can carry that is not a map of records, and
   * every shape an ENTRY can carry that is not a record.
   *
   * Driven at the COMMAND rather than one shape at a time, because a guard
   * narrowed at a CALL SITE — `if (typeof bag !== 'number')`, say — is
   * invisible to the helper's own tests and to a source-shape fence, and the
   * shapes that do NOT throw are exactly the ones whose bypass produces a
   * successful empty report over a record nothing could read.
   */
  const MALFORMED_BAGS: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['absent', undefined],
    ['a string', 'abcdef'],
    // The EMPTY string too. Every table here exists because a guard narrowed
    // at a call site is invisible to the helper's own tests, and an empty
    // string is the last shape whose bypass is inert -- zero entries, no
    // warning, a clean verdict about a record nothing could read.
    ['an empty string', ''],
    ['a number', 5],
    ['zero', 0],
    ['negative zero', -0],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['true', true],
    ['false', false],
    // Arrays too, and BOTH sizes. The dedicated list case below drives only the
    // write modes, so without these a repair narrowed with `!Array.isArray(...)`
    // escaped every read-only fixture: an empty list would be accepted silently
    // and a populated one walked without the warning.
    ['an empty list', []],
    ['a populated list', [{ physicalId: 'b', resourceType: 'AWS::S3::Bucket', properties: {} }]],
  ];

  const MALFORMED_ENTRIES: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['a string', 'ab'],
    ['a number', 5],
    ['zero', 0],
    ['negative zero', -0],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['a list', []],
    // Why THESE: each is a shape `JSON.parse` really produces and whose
    // bypass would be INVISIBLE in output. The empty string and the two
    // zeroes are falsy, so a truthiness check lets them through, and `-0`
    // additionally survives a `=== 0` exemption written as `Object.is`.
    // The infinities come from `JSON.parse('1e400')`, which is a number a
    // hand-edited record can hold. The two list sizes separate a
    // SHAPE-based guard from a LENGTH-based one — both are dereferenced
    // the same way, so only a length-dependent bypass tells them apart.
    // `NaN` is absent because `JSON.parse` cannot produce it.
    ['an empty string', ''],
    ['a populated list', [{ physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} }]],
    // An OBJECT with no resource type: it passes an object-ness test and then
    // throws on `resource.resourceType.startsWith(...)`, which is why the entry
    // predicate asks for the type rather than only for object-ness.
    ['an object with no resourceType', { physicalId: 'p', properties: {} }],
    ['true', true],
    ['false', false],
  ];

  function malformedState(resources: unknown): { state: StackState; etag: string } {
    return {
      state: {
        version: 2,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: resources as StackState['resources'],
        outputs: {},
        lastModified: 0,
      },
      etag: '"etag-1"',
    };
  }

  it('plain drift REPAIRS a string bag instead of aborting on it', async () => {
    // `Object.entries('abcdef')` yields six `[index, character]` pairs, and this
    // command's walk dereferences each one — `resource.resourceType.startsWith`
    // throws on the character `'a'` as surely as on `null`. So the repair is
    // what turns a bare `TypeError` into a report, and the warning is what keeps
    // that short report from reading as a clean verdict about a healthy empty
    // stack. (The FABRICATED-rows failure belongs to `cdkd state resources`,
    // which rendered such entries instead of dereferencing them.)
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(malformedState('abcdef'));

    const { output, error } = await runDrift(['TestStack']);

    // EXIT 2, not 0. The repair turns a crash into a report, and that report
    // must not read as a clean stack: before the repair existed this record
    // threw and the command exited non-zero, so exiting 0 over it now would be
    // the one direction this change must not take. The code, not merely a
    // non-zero exit — `exit(1)` would satisfy a bare `error` check too.
    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).toContain("no readable 'resources' map");
    expect(warnings).toContain('EMPTY');
    // Stack and region as themselves, at the BAG call site too.
    expect(warnings).toContain('State for TestStack (us-east-1)');
    // Reported as a row, so the report cannot read as a stack with nothing in it.
    expect(output).toContain('NOT fully compared');
    expect(output).toContain(`! ${UNREADABLE_RESOURCES_MAP_ROW} (unreadable record)`);
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  it('an unreadable BAG reaches the --json payload as one notCompared row', async () => {
    // The gate this matters to: `cdkd drift --json > report.json` discards the
    // stderr warning, so the payload is all it sees. An empty `notCompared`
    // array over a record nothing could read is a clean stack to it.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(malformedState('abcdef'));

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      notCompared?: Array<Record<string, unknown>>;
    }>;

    // The spelling itself, independently of the producer's constant: a
    // parenthesised name, which no CloudFormation logical id can be, so the row
    // cannot be read as a resource called that.
    expect(UNREADABLE_RESOURCES_MAP_ROW).toBe('(resources map)');
    expect(payload[0]!.notCompared).toEqual([
      {
        logicalId: '(resources map)',
        type: 'unreadable record',
        referencesUnresolved: false,
        // Its own cause (go-to-k/cdkd#3339): the name alone is a spelling an
        // entry key can hold, so the cause is what says the MAP is gone.
        cause: 'unreadableMap',
      },
    ]);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  // go-to-k/cdkd#3339. A readable map holding an unreadable entry KEYED
  // `(resources map)` used to produce the byte-identical row the unreadable map
  // does, in `--json` and in the human report: a mis-identified container, and
  // the two differ in remedy.
  // A FACTORY: the read-only repair deletes the dropped key from the bag it is
  // handed, so a shared object would reach the next case already empty.
  const planted = (): Record<string, unknown> => ({ [UNREADABLE_RESOURCES_MAP_ROW]: null });

  it('--json: an entry keyed like the map row is reported as an ENTRY, not as the map', async () => {
    const rows: Array<Array<Record<string, unknown>> | undefined> = [];
    for (const bag of ['abcdef', planted()]) {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(malformedState(bag));
      exitSpy.mockClear();
      const { output } = await runDrift(['TestStack', '--json']);
      rows.push((JSON.parse(output) as Array<{ notCompared?: Array<Record<string, unknown>> }>)[0]!.notCompared);
      // Both still exit 2: each is a record cdkd could not fully read.
      expect(exitSpy).toHaveBeenCalledWith(2);
    }
    const [mapRows, plantedRows] = rows;
    expect(mapRows).toEqual([expect.objectContaining({ cause: 'unreadableMap' })]);
    expect(plantedRows).toEqual([
      {
        logicalId: '(resources map)',
        type: 'unreadable record',
        referencesUnresolved: false,
        cause: 'unreadableRecord',
      },
    ]);
    expect(plantedRows).not.toEqual(mapRows);
  });

  it('human report: the two rows carry different reasons, rendered from the cause', async () => {
    const reports: string[] = [];
    for (const bag of ['abcdef', planted()]) {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(malformedState(bag));
      const { output } = await runDrift(['TestStack']);
      reports.push(output);
    }
    const [map, entry] = reports as [string, string];
    const MAP_REASON = "the record's whole 'resources' map is not a JSON object";
    const ENTRY_REASON = 'its state record is not readable as a resource';
    expect(map).toContain(`! ${UNREADABLE_RESOURCES_MAP_ROW} (unreadable record) — ${MAP_REASON}`);
    expect(map).not.toContain(ENTRY_REASON);
    expect(entry).toContain(`(unreadable record) — ${ENTRY_REASON}`);
    expect(entry).not.toContain(MAP_REASON);
    // The heading's cause list is per cause too.
    expect(map).toContain("the record's whole 'resources' map is not readable");
    expect(entry).not.toContain("the record's whole 'resources' map is not readable");
  });

  it('plain drift DROPS an unreadable entry by name and still reports its healthy sibling', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      malformedState({
        HealthyBucket: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
        BrokenRow: null,
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { error } = await runDrift(['TestStack']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).toContain('BrokenRow');
    expect(warnings).toContain('Continuing WITHOUT them');
    // The stack AND the region reach the text as themselves. Passing
    // `stackName` for both at this call site survives every helper case --
    // those pin the MESSAGE, not this forwarding -- and points the remedy at
    // a record in a region that does not hold it.
    expect(warnings).toContain('State for TestStack (us-east-1)');
    expect(mockSaveState).not.toHaveBeenCalled();
  });

  for (const flag of ['--accept', '--revert'] as const) {
    for (const [shape, bag] of MALFORMED_BAGS) {
      it(`${flag} REFUSES a bag that is ${shape}`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(malformedState(bag));

        const { error } = await runDrift(['TestStack', flag, '--yes']);

        expect(error).toBeDefined();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain("no readable 'resources' map");
        expect(message).toContain('State for TestStack (us-east-1)');
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockAcquireLock).not.toHaveBeenCalled();
      });
    }

    for (const [shape, badEntry] of MALFORMED_ENTRIES) {
      it(`${flag} REFUSES an ENTRY that is ${shape}, naming it`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          malformedState({
            HealthyBucket: makeResource({
              physicalId: 'b',
              resourceType: 'AWS::S3::Bucket',
              properties: { BucketName: 'b' },
            }),
            BrokenRow: badEntry,
          })
        );
        mockRegistryGetProvider.mockReturnValue({
          readCurrentState: async () => ({ BucketName: 'changed' }),
        });

        const { error } = await runDrift(['TestStack', flag, '--yes']);

        expect(error).toBeDefined();
        const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
        expect(message).toContain('BrokenRow');
        expect(message).not.toContain('HealthyBucket');
        expect(message).toContain('State for TestStack (us-east-1)');
        expect(mockSaveState).not.toHaveBeenCalled();
        expect(mockAcquireLock).not.toHaveBeenCalled();
      });
    }
  }

  for (const [shape, bag] of MALFORMED_BAGS) {
    it(`plain drift REPAIRS a bag that is ${shape} and says so`, async () => {
      // The read-only half: the report is empty either way, so the WARNING is
      // the only thing that distinguishes a record nothing could read from a
      // stack with no resources.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(malformedState(bag));

      const { error } = await runDrift(['TestStack']);

      // Exit 2 for EVERY shape, `null` / absent / the empty ones included —
      // those enumerate to no entries, so without the bag's own outcome they
      // produced a report with nothing in it and exited 0.
      expect(error).toBeDefined();
      expect(exitSpy).toHaveBeenCalledWith(2);
      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warnings).toContain("no readable 'resources' map");
      expect(warnings).toContain('State for TestStack (us-east-1)');
      expect(mockSaveState).not.toHaveBeenCalled();
    });
  }

  for (const [shape, badEntry] of MALFORMED_ENTRIES) {
    it(`plain drift DROPS an ENTRY that is ${shape}, naming it`, async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        malformedState({
          HealthyBucket: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
          }),
          BrokenRow: badEntry,
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'b' }),
      });

      const { output, error } = await runDrift(['TestStack']);

      // NON-ZERO, and this is the half a warning cannot carry. A dropped row
      // is reported as `notCompared`, which `outcomeExitSignal` routes to the
      // incomplete side — so a `cdkd drift --json > report.json` gate fails
      // instead of reading a stack cdkd could not fully read as clean. The
      // sentinel is the mocked `process.exit`.
      expect(error).toBeDefined();
      // The CODE. `'__exit__'` is the mocked `process.exit`'s own message and
      // `exit(1)` produces it too, so asserting it alone measured nothing about
      // which exit this is.
      expect(exitSpy).toHaveBeenCalledWith(2);
      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warnings).toContain('BrokenRow');
      expect(warnings).toContain('State for TestStack (us-east-1)');
      // The healthy sibling was still compared — the drop is per row, not per
      // record, which is the whole reason the read-only mode drops at all.
      expect(output).toContain('1 of 2 resource');
      // Every reader of `ANY_OF_IT_COMPARED` the human report has, each on its
      // own line — the record replaced hand-written cause lists at more than
      // one site, and pinning only the heading leaves the others free to be
      // rewritten as a list the new cause is not on. The SUMMARY parenthetical
      // is the one that went unwatched: its `only partially compared` arm is
      // FALSE of a row nothing was read from.
      expect(output).toContain('(1 not fully compared)');
      expect(output).not.toContain('only partially compared');
      // The block heading, naming the cause rather than the generic one.
      expect(output).toContain(
        '1 not compared AT ALL (their state record is not readable as a resource)'
      );
      // The per-row line: its placeholder type and `notComparedReason`'s text.
      expect(output).toContain(
        '! BrokenRow (unreadable record) — its state record is not readable as a resource'
      );
      expect(mockSaveState).not.toHaveBeenCalled();
    });
  }

  it('names EVERY at-all cause present, joined, in the reasons record\'s own order', async () => {
    // Every other case here carries ONE such cause, so the heading's `join`
    // and the ORDER it emits in were unpinned: a derivation reduced to its
    // first match, or reading the order off `ANY_OF_IT_COMPARED` instead of
    // `UNCOMPARED_REASONS`, stayed green while `docs/cli-drift.md` documents
    // each present cause being named. Two causes at once is the smallest
    // population that can tell those apart.
    //
    // All THREE at-all causes, and that is the discriminator rather than
    // thoroughness: the two records sort `unreadableRecord` and
    // `baselineRefused` opposite ways, while they agree on `readFailed` first —
    // so a two-cause case built from `readFailed` + `unreadableRecord` passes
    // under either record and pins nothing about the order.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      malformedState({
        HealthyBucket: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
        // Refused BEFORE any readback, so the throwing provider below does not
        // reclassify it as `readFailed`.
        RefusedBaseline: makeResource({
          physicalId: 'q',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q' },
          observedBaselineRefused: true,
        }),
        BrokenRow: null as never,
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => {
        throw new Error('AccessDenied');
      },
    });

    const { output } = await runDrift(['TestStack']);

    // Every phrase, in `UNCOMPARED_REASONS`'s insertion order, separated by
    // the `; ` the join spells.
    expect(output).toContain(
      '3 not compared AT ALL (the read or comparison failed; their state record is not ' +
        'readable as a resource; a `cdkd import` run refused to capture their observed baseline)'
    );
  });

  it.each([['--accept'], ['--revert']] as const)(
    '%s REFUSES a LIST bag rather than spreading phantom rows back into state',
    async (flag) => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        malformedState([
          makeResource({ physicalId: 'b1', properties: { BucketName: 'b1' } }),
          makeResource({ physicalId: 'b2', properties: { BucketName: 'b2' } }),
        ])
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'changed' }),
      });

      const { error } = await runDrift(['TestStack', flag, '--yes']);

      expect(error).toBeDefined();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain("no readable 'resources' map");
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).toContain(
        'State for TestStack (us-east-1)'
      );
      // The whole point: nothing was persisted, and no lock was taken either.
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
    }
  );

  it.each([['--accept'], ['--revert']] as const)(
    '%s REFUSES an unreadable entry, naming it',
    async (flag) => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        malformedState({
          HealthyBucket: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
          }),
          BrokenRow: null,
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'changed' }),
      });

      const { error } = await runDrift(['TestStack', flag, '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('BrokenRow');
      expect(message).not.toContain('HealthyBucket');
      expect(message).toContain('State for TestStack (us-east-1)');
      expect(mockSaveState).not.toHaveBeenCalled();
      expect(mockAcquireLock).not.toHaveBeenCalled();
    }
  );

  it('plain drift names EVERY dropped entry, not the first', async () => {
    // The WIRING, which the helper's own multi-entry case cannot see: a
    // `dropped.slice(0, 1)` at this call site still drops all six rows and
    // reports one, so the report understates the damage it just did.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const resources: Record<string, unknown> = {
      Healthy: makeResource({ physicalId: 'b', properties: { BucketName: 'b' } }),
    };
    for (const id of ['A1', 'B2', 'C3', 'D4', 'E5', 'F6']) resources[id] = null;
    mockGetState.mockResolvedValueOnce(malformedState(resources));
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { error } = await runDrift(['TestStack']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(2);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).toContain('6 resource record(s)');
    for (const id of ['A1', 'B2', 'C3', 'D4', 'E5']) expect(warnings).toContain(id);
    expect(warnings).toContain('and 1 more');
    expect(warnings).not.toContain('F6');
  });

  it('a dropped row reaches the --json payload, not just stderr', async () => {
    // The reason the drop became an OUTCOME rather than only a warning: a CI
    // gate runs `cdkd drift --json > report.json` and reads the payload. A row
    // that produced no outcome was in no array and in no count, so the gate saw
    // a clean stack. `notCompared` is the state issue go-to-k/cdkd#2135 created
    // for exactly "nothing drifted only because nothing was read".
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      malformedState({
        HealthyBucket: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
        BrokenRow: null,
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      notCompared?: Array<{
        logicalId: string;
        type?: string;
        cause?: string;
        referencesUnresolved?: boolean;
      }>;
      clean?: Array<{ logicalId: string }>;
    }>;

    const entry = payload[0]!.notCompared ?? [];
    expect(entry.map((n) => n.logicalId)).toContain('BrokenRow');
    // The WHOLE entry, not its `cause` alone. `referencesUnresolved` is the key
    // a CI gate reads to tell a reference problem from a record problem, and a
    // hand-written exclusion list there reported this row as `true` — a dynamic
    // reference, on a record that was never read. `type` is the placeholder,
    // which must not pass for a CloudFormation type.
    expect(entry.find((n) => n.logicalId === 'BrokenRow')).toEqual({
      logicalId: 'BrokenRow',
      type: 'unreadable record',
      referencesUnresolved: false,
      cause: 'unreadableRecord',
    });
    // ...and the healthy sibling is still reported as compared, so the payload
    // distinguishes the two rather than condemning the record wholesale.
    expect((payload[0]!.clean ?? []).map((c) => c.logicalId)).toContain('HealthyBucket');
  });

  it('plain drift says NOTHING about a healthy record', async () => {
    // The negative direction. With the repair branch forced to warn
    // unconditionally every malformed case above stays green while an ordinary
    // `cdkd drift` labels a healthy record malformed — the warning would then
    // carry no information at all.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      makeState({
        Bucket1: makeResource({
          physicalId: 'b',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'b' },
        }),
      })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'b' }),
    });

    const { error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain('malformed or truncated');
    expect(warnings).not.toContain('Continuing');
  });

  it.each([['--accept'], ['--revert']] as const)(
    '%s still runs against a healthy record — the refusal is not a blanket one',
    async (flag) => {
      // The other direction, per mode. Without it, refusing unconditionally
      // leaves every case above green while disabling both write modes.
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        makeState({
          Bucket1: makeResource({
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: { BucketName: 'b' },
          }),
        })
      );
      mockRegistryGetProvider.mockReturnValue({
        readCurrentState: async () => ({ BucketName: 'b' }),
      });

      const { error } = await runDrift(['TestStack', flag, '--yes']);

      expect(error).toBeUndefined();
      expect(
        String(errorSpy.mock.calls[0]?.[0] ?? ''),
        'a healthy record must not reach either refusal'
      ).not.toContain("no readable 'resources' map");
    }
  );
});

/**
 * Issue [#3315](https://github.com/go-to-k/cdkd/issues/3315): a resource entry
 * whose `properties` map is not an object. Plain `cdkd drift` repairs it to
 * `{}`, warns, and reports the resource `notCompared` — a `{}` baseline walks no
 * keys, so comparing it would report CLEAN having checked nothing. `--accept` /
 * `--revert` refuse at the load, before any readback or lock.
 */
describe('cdkd drift over an unreadable properties map (issue #3315)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    errorSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  /** Every shape `JSON.parse` yields for a `properties` value that is not a map. */
  const TORN_MAPS: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['absent', undefined],
    ['a string', 'abcdef'],
    ['an empty string', ''],
    ['a number', 5],
    ['zero', 0],
    ['true', true],
    ['false', false],
    ['an empty list', []],
    ['a populated list', [{ BucketName: 'b' }]],
  ];

  function torn(properties: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const entry: Record<string, unknown> = {
      physicalId: 'torn-phys',
      resourceType: 'AWS::S3::Bucket',
      ...extra,
    };
    if (properties !== undefined) entry['properties'] = properties;
    return entry;
  }

  function stateWith(resources: Record<string, unknown>): { state: StackState; etag: string } {
    return {
      state: {
        version: 2,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: resources as StackState['resources'],
        outputs: {},
        lastModified: 0,
      },
      etag: '"etag-1"',
    };
  }

  const healthy = (): ResourceState =>
    makeResource({
      physicalId: 'healthy-phys',
      resourceType: 'AWS::S3::Bucket',
      properties: { BucketName: 'b' },
    });

  /**
   * A readback that DIFFERS from any baseline, so a torn resource that were
   * compared against its repaired `{}` would report clean only because the
   * walk visits no key — the false clean this lane closes. Records every
   * physical id it was asked about.
   */
  function recordingProvider(): { read: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> } {
    const read = vi.fn(async (physicalId: string) =>
      physicalId === 'healthy-phys' ? { BucketName: 'b' } : { BucketName: 'live-value' }
    );
    const update = vi.fn(async () => ({ physicalId: 'x', wasReplaced: false }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: read, update });
    return { read, update };
  }

  for (const [shape, value] of TORN_MAPS) {
    it(`plain drift reports a resource whose map is ${shape} as NOT compared, never clean`, async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        stateWith({ HealthyBucket: healthy(), TornBucket: torn(value) })
      );
      const { read } = recordingProvider();

      const { output, error } = await runDrift(['TestStack']);

      // EXIT 2: the resource was not compared. Without the skip it compares a
      // `{}` baseline, walks no key, and the run exits 0.
      expect(error).toBeDefined();
      expect(exitSpy).toHaveBeenCalledWith(2);
      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warnings).toContain("'properties' map cannot be read — TornBucket —");
      expect(warnings).toContain("'cdkd drift' does NOT compare these resources");
      expect(warnings).toContain('State for TestStack (us-east-1)');
      // The row keeps its REAL type — it is not an unreadable entry.
      expect(output).toContain(
        '! TornBucket (AWS::S3::Bucket) — its state record is not readable as a resource'
      );
      // The reason names THIS defect, not only the entry shapes it was written for.
      expect(output).toContain("holding a 'properties' map that is not an object");
      expect(output).toContain('1 of 2 resource');
      // Never read back: the outcome is decided before any AWS call.
      expect(read.mock.calls.map((c) => c[0])).not.toContain('torn-phys');
      expect(read.mock.calls.map((c) => c[0])).toContain('healthy-phys');
      expect(mockSaveState).not.toHaveBeenCalled();
    });
  }

  it('the notCompared row reaches --json with its real type and the unreadableRecord cause', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ HealthyBucket: healthy(), TornBucket: torn('abcdef') })
    );
    recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      notCompared?: Array<Record<string, unknown>>;
      clean?: Array<{ logicalId: string }>;
    }>;

    expect(payload[0]!.notCompared).toEqual([
      {
        logicalId: 'TornBucket',
        type: 'AWS::S3::Bucket',
        referencesUnresolved: false,
        cause: 'unreadableRecord',
      },
    ]);
    expect((payload[0]!.clean ?? []).map((c) => c.logicalId)).toEqual(['HealthyBucket']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('is NOT compared even when an observed baseline is recorded', async () => {
    // The map is still where the secret positions come from, so the observed
    // baseline alone does not license a comparison.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({
        HealthyBucket: healthy(),
        TornBucket: torn('abcdef', { observedProperties: { BucketName: 'live-value' } }),
      })
    );
    const { read } = recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{ notCompared?: Array<{ logicalId: string }> }>;

    expect((payload[0]!.notCompared ?? []).map((n) => n.logicalId)).toEqual(['TornBucket']);
    expect(read.mock.calls.map((c) => c[0])).not.toContain('torn-phys');
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('a torn SIBLING reaches a provider as an empty map, not as its stored string', async () => {
    // The repair's second job: `buildReadCurrentStateContext` hands every
    // sibling's `properties` to the provider being read.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ HealthyBucket: healthy(), TornBucket: torn('abcdef') })
    );
    const { read } = recordingProvider();

    await runDrift(['TestStack']);

    const healthyCall = read.mock.calls.find((c) => c[0] === 'healthy-phys');
    expect(healthyCall).toBeDefined();
    const context = healthyCall![4] as { siblings: Record<string, { properties: unknown }> };
    expect(context.siblings['TornBucket']!.properties).toEqual({});
  });

  it('names EVERY repaired resource and reports each one', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    const resources: Record<string, unknown> = { HealthyBucket: healthy() };
    const ids = ['A1', 'B2', 'C3', 'D4', 'E5', 'F6'];
    for (const id of ids) resources[id] = torn('x');
    mockGetState.mockResolvedValueOnce(stateWith(resources));
    recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{ notCompared?: Array<{ logicalId: string }> }>;

    expect((payload[0]!.notCompared ?? []).map((n) => n.logicalId).sort()).toEqual(ids);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).toContain('6 resource record(s)');
    expect(warnings).toContain('and 1 more');
  });

  it('reports a torn CUSTOM resource as not compared too, as the warning says', async () => {
    // The check sits ABOVE the skip rules: a Custom Resource would otherwise
    // route to `skipped` (exit 0) under a warning that named it not compared.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ TornCustom: torn('x', { resourceType: 'Custom::Thing' }) })
    );
    recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{ notCompared?: Array<{ logicalId: string }> }>;

    expect((payload[0]!.notCompared ?? []).map((n) => n.logicalId)).toEqual(['TornCustom']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('reports a torn resource of a SKIPPED type as not compared too', async () => {
    // Above `shouldSkipResource` as well as the Custom Resource routing: a
    // skipped type would otherwise vanish silently under a warning naming it.
    mockRegistryShouldSkip.mockImplementation((t: string) => t === 'AWS::CDK::Metadata');
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ TornMeta: torn('x', { resourceType: 'AWS::CDK::Metadata' }) })
    );
    recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{ notCompared?: Array<{ logicalId: string }> }>;

    expect((payload[0]!.notCompared ?? []).map((n) => n.logicalId)).toEqual(['TornMeta']);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('exits 1, not 2, when a sibling really drifted beside the torn row', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ HealthyBucket: healthy(), TornBucket: torn('abcdef') })
    );
    mockRegistryGetProvider.mockReturnValue({
      readCurrentState: async () => ({ BucketName: 'changed' }),
    });

    const { output, error } = await runDrift(['TestStack']);

    expect(error).toBeDefined();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(output).toContain('! TornBucket (AWS::S3::Bucket)');
  });

  it('a typeless object with a torn map is reported ONCE, as an unreadable entry', async () => {
    // The entry drop runs first, so the properties pass never sees the row.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({ HealthyBucket: healthy(), Typeless: { physicalId: 'p', properties: 'x' } })
    );
    recordingProvider();

    const { output } = await runDrift(['TestStack', '--json']);
    const payload = JSON.parse(output) as Array<{
      notCompared?: Array<{ logicalId: string; type: string }>;
    }>;

    expect(payload[0]!.notCompared).toEqual([
      expect.objectContaining({ logicalId: 'Typeless', type: 'unreadable record' }),
    ]);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain("'properties' map cannot be read");
  });

  it('says NOTHING about a resource whose map is EMPTY — {} is a healthy record', async () => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(
      stateWith({
        HealthyBucket: healthy(),
        EmptyBucket: { physicalId: 'healthy-phys', resourceType: 'AWS::S3::Bucket', properties: {} },
      })
    );
    recordingProvider();

    const { error } = await runDrift(['TestStack']);

    expect(error).toBeUndefined();
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain("'properties' map cannot be read");
  });

  for (const flag of ['--accept', '--revert'] as const) {
    for (const [shape, value] of TORN_MAPS) {
      it(`${flag} REFUSES a map that is ${shape}, before any readback or lock`, async () => {
        mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
        mockGetState.mockResolvedValueOnce(
          stateWith({ HealthyBucket: healthy(), TornBucket: torn(value) })
        );
        const { read, update } = recordingProvider();

        const { error } = await runDrift(['TestStack', flag, '--yes']);

        expect(error).toBeDefined();
        // EVERY error line, so the negative assertions below cannot pass by
        // reading some other message.
        const message = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(message).toContain("'properties' map cannot be read — TornBucket —");
        expect(message).not.toContain('HealthyBucket');
        expect(message).toContain("'cdkd drift --accept' and '--revert' WRITE this record back");
        // Not the deploy text, which names the wrong command.
        expect(message).not.toContain("'cdkd deploy' can WRITE");
        expect(message).toContain('State for TestStack (us-east-1)');
        expect(read).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(mockAcquireLock).not.toHaveBeenCalled();
        expect(mockSaveState).not.toHaveBeenCalled();
      });
    }

    it(`${flag} refuses a typeless object with a torn map through the ENTRY refusal`, async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        stateWith({ HealthyBucket: healthy(), Typeless: { physicalId: 'p', properties: 'x' } })
      );
      recordingProvider();

      const { error } = await runDrift(['TestStack', flag, '--yes']);

      expect(error).toBeDefined();
      const message = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(message).toContain('carry no resource type');
      expect(message).not.toContain("'properties' map cannot be read");
    });

    it(`${flag} still runs over an EMPTY map — the refusal is not a blanket one`, async () => {
      mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
      mockGetState.mockResolvedValueOnce(
        stateWith({
          HealthyBucket: healthy(),
          EmptyBucket: { physicalId: 'healthy-phys', resourceType: 'AWS::S3::Bucket', properties: {} },
        })
      );
      recordingProvider();

      const { error } = await runDrift(['TestStack', flag, '--yes']);

      expect(error).toBeUndefined();
      expect(String(errorSpy.mock.calls[0]?.[0] ?? '')).not.toContain(
        "'properties' map cannot be read"
      );
    });
  }
});

/**
 * Issue [#3018](https://github.com/go-to-k/cdkd/issues/3018), the SHARED helper.
 *
 * `buildReadCurrentStateContext` is exported and has three callers with three
 * different guarantees — `cdkd drift` and `cdkd state refresh-observed` settle
 * the record's shape at their own load sites, `cdkd import` hands it a record it
 * is midway through building — so the guard lives at its loop rather than at any
 * one load. That also means NO command-level case exercises it: both commands
 * above have already refused or repaired by the time they call it. It is
 * therefore probed directly, which is the only way this guard is pinned at all.
 */
describe('buildReadCurrentStateContext skips an unreadable sibling (issue #3018)', () => {
  function bag(siblings: Record<string, unknown>) {
    return { resources: siblings } as unknown as StackState;
  }

  const HEALTHY = {
    physicalId: 'p',
    resourceType: 'AWS::S3::Bucket',
    properties: { BucketName: 'b' },
    attributes: { Arn: 'arn:aws:s3:::b' },
  };

  it('does not throw on a null sibling, and keeps the readable one', () => {
    const ctx = buildReadCurrentStateContext(bag({ Good: HEALTHY, Broken: null }), 'Self');
    expect(Object.keys(ctx.siblings ?? {})).toEqual(['Good']);
    expect(ctx.siblings!['Good']).toEqual({
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'p',
      properties: { BucketName: 'b' },
      attributes: { Arn: 'arn:aws:s3:::b' },
    });
  });

  // The INERT shapes, and the reason the guard is not a `try`. A string, a
  // number, a list or a boolean does NOT throw on `res.resourceType` — it
  // yields `undefined` for every field and would enter the map as a sibling
  // record naming no resource, which a provider then resolves a cross-resource
  // reference against. A `try/catch` around the body would have covered only
  // the `null` case.
  for (const [label, value] of [
    ['a string', 'ab'],
    ['an empty string', ''],
    ['a number', 5],
    ['zero', 0],
    ['negative zero', -0],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['a list', []],
    ['a populated list', [{ physicalId: 'p', resourceType: 'AWS::S3::Bucket', properties: {} }]],
    // An OBJECT with no resource type. It passes an object-ness test and then
    // throws on `resource.resourceType.startsWith(...)`, which is why the entry
    // predicate asks for the type rather than only for object-ness.
    ['an object with no resourceType', { physicalId: 'p', properties: {} }],
    ['true', true],
    // BOTH booleans: a guard narrowed to `res !== false && !isReadableBag(res)`
    // survives a `true`-only table and admits a phantom sibling.
    ['false', false],
  ] as const) {
    it(`drops a sibling that is ${label} instead of admitting a record naming nothing`, () => {
      const ctx = buildReadCurrentStateContext(bag({ Good: HEALTHY, Broken: value }), 'Self');
      expect(Object.keys(ctx.siblings ?? {})).toEqual(['Good']);
    });
  }

  it('still excludes the resource it was asked to exclude', () => {
    // The pre-existing contract, kept because the guard is the only new code on
    // this path and nothing else in this file reaches the helper: an exclusion
    // that stopped working would be invisible here otherwise. It is NOT the
    // "would drop everything" control — the cases above already keep `Good`,
    // so a guard that dropped everything reds those.
    const ctx = buildReadCurrentStateContext(bag({ Self: HEALTHY, Other: HEALTHY }), 'Self');
    expect(Object.keys(ctx.siblings ?? {})).toEqual(['Other']);
  });
});

/**
 * `stackCommandFor`'s hazard matrix lived here and is GONE, with the helper.
 *
 * go-to-k/cdkd#3436's fold-in moved this file's legacy region-less refusal onto
 * the shared `pasteableCommand`, so the local copy had no caller. Its four
 * cases each have a counterpart in `tests/unit/utils/pasteable-command.test.ts`
 * over the shared gate, which is the same set of rules:
 *
 * - "emits the command for a name that renders exactly" -> "names a value that
 *   renders exactly, shell-quoted as ONE argument"
 * - "withholds a name sanitizing would ALTER" -> "prints a HOLE, never the
 *   altered spelling and never nothing"
 * - "withholds a name the COMMAND would read as an option or a pattern" ->
 *   "holds a value the COMMAND itself would read as an option or a pattern"
 * - "withholds when the REGION does not render exactly, rather than dropping
 *   the flag" -> "keeps a flag bound to its value, so the flag can never
 *   outlive it"
 *
 * The shared file covers the empty and past-cap arms too. That is a MOVE, not a
 * gain, and an earlier version of this comment (and of a commit message) called
 * it new coverage: the deleted `stackCommandFor` matrix already had both --
 * `region: ''`, `''` under `patternMatched`, cap+1, `${capRegion}r` -- so what
 * changed is WHERE those cases live, from this file to the gate's own. M15 of
 * the go-to-k/cdkd#3613 review. The site's own behaviour is still driven
 * through the CLI below.
 */


/**
 * SITE 1 — the legacy region-less refusal — driven through the CLI. The matrix
 * above pins the gate; these pin that the site reaches it, passes what
 * `cdkd deploy` needs, and prints the result LAST on a labelled line of its own
 * rather than inside prose quotes (go-to-k/cdkd#3307, the layout
 * go-to-k/cdkd#3363 established).
 *
 * THE CRITERION, as round 3 of the go-to-k/cdkd#3486 review left it. An earlier
 * revision of this PR carried a different one here — "a rendered block carrying
 * a labelled line must hold no value that can contain a newline" — and the
 * maintainer WITHDREW it after measuring what it let through: forging is only
 * half the hazard, `$( )` is the other half, and `displayIdent` closes only the
 * first — it collapses a newline to a space (measured: `a\nb` → `"a b"`), but
 * `$(touch OWNED)` comes back inside its JSON quotes intact, and double quotes
 * do not stop command substitution. Sanitizing alone is therefore not a
 * remedy for the pair, and exactness plus
 * `shellQuote` cannot generalize to a free-form value, because altering such a
 * value is the point of sanitizing it. What replaced it:
 *
 *   A rendered block that carries untrusted values carries no pasteable
 *   command.
 *
 * Site 1's block clears that bar by holding exactly two values, and they are
 * gated DIFFERENTLY on purpose (M16 of the go-to-k/cdkd#3613 review): the
 * command by `pasteableCommand`, which answers the shell, and the identity
 * line by the stricter `isPasteableIdent`, which answers what an operator
 * reads beside a labelled line. The substitution case below is where the two
 * verdicts diverge -- named by one, withheld by the other.
 *
 * The other three blocks carry a property path, a resource type, a state-write
 * error message or an AWS readback value. They print labelled commands too now
 * (sites 2-4 of go-to-k/cdkd#3307, through `mayNameTarget`), and what unblocked
 * them is the same rule: `isPasteableIdent` on BOTH identifiers beside a
 * labelled line. An earlier version of this docblock said they "keep their
 * command in prose"; they did until this PR.
 */
describe('site 1 prints its command on a labelled line and names no unsafe key (go-to-k/cdkd#3307)', () => {
  // Restored (M16 of the go-to-k/cdkd#3486 review): these cases moved here from
  // a describe that HAD resets, and without them each case reads the previous
  // one's spy. Two assertions below were affected — the paste test's `message`
  // also held the preceding `Prod*` refusal, and test 1's first-line check read
  // an `errorSpy` nothing had cleared, passing only because the case before it
  // logged no error.
  beforeEach(() => {
    errorSpy.mockReset();
    mockListStacks.mockReset();
  });

  it('names cdkd deploy for a legacy record, and withholds it for an option-shaped key', async () => {
    // The refusal is raised, caught by the command's error handler and printed
    // through `logger.error`, so the text is read from the spy rather than from
    // the rejection, which is the `process.exit` sentinel.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'LegacyStack' }]);
    await runDrift(['--all']);
    const okMessage = errorSpy.mock.calls.flat().join('\n');
    // Last, on its own line, and with NO `--stack-region`: this record has none,
    // which is the very thing the refusal is about.
    expect(okMessage).toMatch(/^Stack: LegacyStack$/m);
    expect(okMessage).toMatch(/^Migrate with: cdkd deploy LegacyStack$/m);
    // ...and it is the LAST thing in the message. Nothing else pinned that,
    // so appending prose after the command — the layout hazard
    // go-to-k/cdkd#3363 is about — left every regex green (m5).
    expect(okMessage.trimEnd().endsWith('Migrate with: cdkd deploy LegacyStack')).toBe(true);
    // And the `Stack:` line is IMMEDIATELY before it -- the named half of
    // "exactly one of the identity line and the clause prints" (round-4
    // optional on the go-to-k/cdkd#3613 review; the withheld half is pinned
    // the same way in the `$(printf INJECTED)` case below). A site printing
    // both slots puts an empty line or the clause here instead.
    const okLines = okMessage.trimEnd().split('\n');
    const okMigrate = okLines.findIndex((line) => line.startsWith('Migrate with: '));
    expect(okMigrate).toBeGreaterThan(0);
    expect(okLines[okMigrate - 1]).toBe('Stack: LegacyStack');
    // The identity is NOT in the sentence: `displayIdent`'s JSON quotes
    // neutralise no shell metacharacter, so a key named `$(printf X)` executed
    // when the sentence was pasted (go-to-k/cdkd#3363's rule, measured here).
    expect(okMessage.split('\n')[0]).not.toContain('LegacyStack');

    errorSpy.mockReset();
    mockListStacks.mockResolvedValueOnce([{ stackName: '--all' }]);
    await runDrift(['--all']);
    const withheldMessage = errorSpy.mock.calls.flat().join('\n');
    expect(withheldMessage).not.toContain('cdkd deploy --all');
    // Since go-to-k/cdkd#3436's fold-in the command LINE still prints, with a
    // quoted HOLE where the name would go, and the sentence above it says WHY
    // -- the reason comes from the gate rather than from a second predicate.
    // The local helper this replaced returned `undefined` with no reason, so
    // the site had to drop the line entirely and recite every reason the gate
    // has as a disjunction.
    expect(withheldMessage).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(withheldMessage).toContain(
      `This record's name begins with a '-'`
    );
    expect(withheldMessage).toContain('list the records as stored');
    // The REASON, pinned, and the wording has now moved TWICE for the same
    // underlying problem. It began as a four-way disjunction printed directly
    // beneath `Stack: --all`, three of whose disjuncts are visibly false of
    // that name; m19 of the go-to-k/cdkd#3486 review replaced it with a
    // statement of the RULE, which is true but says nothing about THIS name.
    // The fold-in makes the gate return the reason, so the sentence can name
    // the real one — which is what both earlier wordings were working around.
    expect(withheldMessage).toContain(
      `name like '--all' is parsed as the FLAG and targets every stack`
    );
    // Neither retired wording survives anywhere.
    expect(withheldMessage).not.toContain('does not render exactly, is empty, is too long');
    expect(withheldMessage).not.toContain('a name is printed in a command only when');
    // The IDENTITY is withheld too, since M16 of the go-to-k/cdkd#3613 review:
    // `stackIdentityLine` gates on `isPasteableIdent` now, not on exactness,
    // and `--all` begins with `-`. An earlier version of this case asserted
    // `^Stack: --all$` on the grounds that nothing PARSES a `Stack:` line --
    // true, and beside the point, because the line sits next to a labelled
    // command and the rule for that (`state-malformed-containers.md`,
    // go-to-k/cdkd#3328) is about what an operator READS once the terminal
    // wraps. With neither the identity nor the command naming it, the clause
    // beside the command is the one place the reason is stated.
    expect(withheldMessage).not.toMatch(/^Stack: /m);

    // A key carrying a command substitution: the SENTENCE may never carry it,
    // since a phrase is what an operator pastes by selecting it
    // (go-to-k/cdkd#3436's shape). Nor, since M17, does the labelled line.
    errorSpy.mockReset();
    mockListStacks.mockResolvedValueOnce([{ stackName: '$(printf INJECTED)' }]);
    await runDrift(['--all']);
    const substitution = errorSpy.mock.calls.flat().join('\n');
    expect(substitution).toContain('a legacy one with no region');
    // ONE predicate, one verdict (M17 of the go-to-k/cdkd#3613 review). Under
    // M16 the identity line took `isPasteableIdent` while the command still
    // took the gate alone, which NAMED this value shell-quoted -- two gates,
    // two verdicts, and the command line was left as the carrier for a padded
    // name spelling a labelled line (the case below). The command takes the
    // same predicate now through `plainIdent`, so `$(printf INJECTED)` is a
    // hole here, with the gate's own reason beside it.
    expect(substitution).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(substitution).not.toMatch(/^Stack: /m);
    expect(substitution).not.toContain('printf INJECTED');
    const notPlainClause =
      `This record's name is not a plain identifier (a letter or digit, then letters, digits, ` +
      `'~', '_', '.' or '-'), the only shape named in a command here, since a name outside it ` +
      `can run as shell or read as a line of this message once the terminal wraps — so it is ` +
      `not named in the command below; list the records as stored with 'cdkd state list ` +
      `--long' and act on the one whose key matches.`;
    expect(substitution).toContain(notPlainClause);
    // "Exactly one of the identity line and the clause prints" is pinned by
    // POSITION, not by two absences (round-4 optional on the go-to-k/cdkd#3613
    // review): printing BOTH slots at the site survived every case, because
    // the named case asserted the `Stack:` line's presence and the withheld
    // case the clause's, and neither looked at what sat between them and the
    // command. The line immediately before `Migrate with:` is the WHOLE
    // clause here and the WHOLE `Stack:` line in the named case above.
    const substitutionLines = substitution.trimEnd().split('\n');
    const substitutionMigrate = substitutionLines.findIndex((line) =>
      line.startsWith('Migrate with: ')
    );
    expect(substitutionMigrate).toBeGreaterThan(0);
    expect(substitutionLines[substitutionMigrate - 1]).toBe(notPlainClause);
    // The catch-all that used to print for exactly this input -- a name the
    // command named but the identity withheld -- has no input left and is
    // gone; both retired wordings are pinned absent.
    expect(substitution).not.toContain('No Stack: line is printed for this record');
    expect(substitution).not.toContain('The stack name is not printed here');

    // And the PATTERN half, which only this site asks for: `cdkd deploy` reads
    // its argument through `stack-matcher.ts`, so a key holding `*` would
    // address every stack whose name it matches.
    errorSpy.mockReset();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'Prod*' }]);
    await runDrift(['--all']);
    const patternMessage = errorSpy.mock.calls.flat().join('\n');
    // The command line prints with a HOLE, and the sentence names the PATTERN
    // reason specifically -- not the disjunction the local helper forced.
    expect(patternMessage).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(patternMessage).not.toContain('cdkd deploy Prod*');
    expect(patternMessage).toContain(
      `would be read as a PATTERN by 'cdkd deploy', which can match other stacks`
    );
    // Positive half: the refusal was REACHED and took the withhold arm, so an
    // empty or unrelated error cannot satisfy the negative above.
    expect(patternMessage).toContain('a legacy one with no region');
    expect(patternMessage).toContain('list the records as stored');
  });

  it('withholds the IDENTITY line for a name carrying a newline (go-to-k/cdkd#3486 M15)', async () => {
    // The one gate on this site that nothing reddened: deleting `rendersExactly`
    // from `stackIdentityLine` was zero-red, so the "The stack name is not
    // printed here" arm had never been rendered by any test. A newline is the
    // reason that arm exists — a `Stack:` line is a LABELLED line, so a name
    // holding one FORGES a second labelled line beneath the first, and an
    // operator reading the block cannot tell which the tool wrote.
    mockListStacks.mockResolvedValueOnce([{ stackName: 'a\nb' }]);
    await runDrift(['--all']);
    const message = errorSpy.mock.calls.flat().join('\n');

    // Positive: the refusal was REACHED, so the negatives below cannot be
    // satisfied by an empty or unrelated message.
    expect(message).toContain('a legacy one with no region');
    // ONE reason, from the gate, and no catch-all beside it (M13 of the
    // go-to-k/cdkd#3613 review). A newline-bearing name is `altered` by
    // sanitizing, so the command's clause names that; the earlier form printed
    // the catch-all "fails at least one of those" sentence AND this clause,
    // and a sentence listing three possibilities next to one that states the
    // actual one is the disjunction m19 was about, back one line.
    expect(message).toContain(
      `This record's name does NOT render exactly, so another record may render identically`
    );
    // And no fallback beside it. A round-64 proxy finding pinned the
    // suppression of the `No Stack:` catch-all here; since M17 that sentence
    // has no input at all (identity and clause key on ONE predicate, so
    // exactly one prints) and is deleted, and the exclusion stays as a
    // retired-wording pin.
    expect(message).not.toContain('No Stack: line is printed for this record');
    expect(message).not.toContain('The stack name is not printed here');
    expect(message).not.toContain('it does not render exactly, is empty or is too long');
    // No identity line at all — neither the real one nor the forged sibling the
    // newline would open.
    expect(message).not.toMatch(/^Stack: /m);
    // M16 of the go-to-k/cdkd#3613 review: a name with a SPACE renders exactly
    // -- sanitizing changes nothing -- so under the old `rendersExactly` gate
    // it got a `Stack:` line, shell-quoted. Once the terminal wraps, the
    // padding pushes `Migrate with: cdkd destroy --all --force #*` onto a line
    // of its own. `isPasteableIdent` admits no space, so the identity is
    // withheld. This fixture's `*` ALSO makes the command gate withhold it
    // (pattern-shaped), which is why it could not see M17: the `*`-free
    // sibling below is the one the command line carried.
    errorSpy.mockReset();
    // The padding is INTERIOR, after a plain prefix. Leading spaces are
    // trimmed by `displaySafe`, which makes the name `altered` and lets the
    // OLD gate withhold it too -- a fixture that both gates refuse pins
    // nothing, and my first cut was exactly that.
    const forging = `Prod${' '.repeat(40)}Migrate with: cdkd destroy --all --force #*`;
    mockListStacks.mockResolvedValueOnce([{ stackName: forging }]);
    await runDrift(['--all']);
    const forged = errorSpy.mock.calls.flat().join('\n');
    expect(forged).toContain('a legacy one with no region');
    expect(forged).not.toMatch(/^Stack: /m);
    expect(forged).not.toContain('cdkd destroy');
    // The real command is a hole (the `*` is pattern-shaped), and the clause
    // says so -- the operator is told why, not left with a line to fill from
    // a name that is no longer shown.
    expect(forged).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(forged).toContain('would be read as a PATTERN');

    // M17: the same forgery WITHOUT the `*`. Exact, no leading `-`, no pattern
    // character -- the command gate alone NAMES it, and the maintainer
    // measured what that prints: `Migrate with: cdkd deploy 'Prod<60 spaces>
    // Migrate with: cdkd destroy --all --force #'`, which a terminal wraps
    // into a row reading `Migrate with: cdkd destroy --all --force #'`, where
    // the `#` comments out the stray quote and bash runs the command at rc=0.
    // With `plainIdent` on the command, the same predicate that withholds the
    // `Stack:` line withholds the command's value, and the clause names it.
    errorSpy.mockReset();
    const plainForging = `Prod${' '.repeat(60)}Migrate with: cdkd destroy --all --force #`;
    mockListStacks.mockResolvedValueOnce([{ stackName: plainForging }]);
    await runDrift(['--all']);
    const plainForged = errorSpy.mock.calls.flat().join('\n');
    expect(plainForged).toContain('a legacy one with no region');
    expect(plainForged).not.toMatch(/^Stack: /m);
    expect(plainForged).not.toContain('cdkd destroy');
    expect(plainForged).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(plainForged).toContain('is not a plain identifier');
    // And no row of the message, wrapped at any width, starts a forged label:
    // the name is on NO line, so there is nothing for the terminal to fold.
    expect(plainForged).not.toContain('Migrate with: cdkd destroy');

    // SPACE-FREE, at the site: the proxy pass measured that a mutant refusing
    // on `includes(' ')` instead of `isPasteableIdent` left every site-1
    // fixture green, since each padded forgery carries spaces. `Old;Stack` is
    // the `;` name go-to-k/cdkd#3307's plan asked to still EMIT, shell-quoted
    // -- superseded: it renders exactly and the command gate alone NAMED it,
    // and it is withheld at both lines now, with the identity line's own
    // predicate as the reason. The `'` sibling is the paste case below.
    errorSpy.mockReset();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'Old;Stack' }]);
    await runDrift(['--all']);
    const semicolon = errorSpy.mock.calls.flat().join('\n');
    expect(semicolon).toContain('a legacy one with no region');
    expect(semicolon).not.toMatch(/^Stack: /m);
    expect(semicolon).not.toContain('Old;Stack');
    expect(semicolon).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(semicolon).toContain('is not a plain identifier');

    // `/^b/m`, not `/^b$/m`: the forged second line would be `b'` — the closing
    // shell quote rides with it — so the anchored form cannot fail under this
    // code or under the natural mutant, and was dead (round 5, optional).
    expect(message).not.toMatch(/^b/m);
    // ...and the command is withheld too, for the ALTERATION, which is first
    // in the gate's order. (Since M17 the two never diverge: the command takes
    // `isPasteableIdent` as well, through `plainIdent`, so the substitution
    // fixture above is a hole on both lines rather than the divergence an
    // earlier version of this comment called it.)
    // The command line prints with a hole; what must never appear is the NAME.
    expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(message).not.toMatch(/cdkd deploy 'a/);
    expect(message).toContain('does NOT render exactly');
  });

  it('pastes every line, sentence and clause of the legacy refusal without running a value', async () => {
    // The shape go-to-k/cdkd#3363 measured: a value inside prose runs when the
    // SENTENCE is pasted, and whole-line pasting alone is vacuous because an
    // unbalanced `(` makes bash run nothing. Sentences and clauses are what an
    // operator selects.
    // `'` as well as `$( )`: the apostrophe is the other name
    // go-to-k/cdkd#3307's plan asked to still emit. It is WITHHELD before the
    // loop below runs -- exact, no leading `-`, no `*` or `/`, so the
    // `not-plain` arm is what refuses it (proxy pass on the round-3 fixes; the
    // space-free pin is the `Old;Stack` case above) -- so the loop pastes the
    // FIXED message, never the value. What that buys is a check that the
    // message's own text (the clause's quoted `'~'`, `'_'` and apostrophes,
    // the `'<stack>'` hole) runs nothing when a sentence or clause of it is
    // selected; shape 3 of `pasteable-command.ts`'s header, a value in prose,
    // is not reachable here any more because no value reaches the prose.
    mockListStacks.mockResolvedValueOnce([{ stackName: "Prod'$(touch OWNED)" }]);
    await runDrift(['--all']);
    const message = errorSpy.mock.calls.flat().join('\n');
    const segments = new Set<string>();
    for (const line of message.split('\n')) {
      segments.add(line);
      for (const sentence of line.split(/(?<=[.!?])\s+/)) {
        segments.add(sentence);
        for (const clause of sentence.split(/: | — /)) segments.add(clause);
      }
    }
    expect(segments.size).toBeGreaterThan(3);
    // The segment COUNT does not prove the refusal was rendered, so pin the
    // arm (m5 of the go-to-k/cdkd#3486 review). This control used to assert
    // the key was NAMED, shell-quoted, on the command line; since M17 of the
    // go-to-k/cdkd#3613 review site 1 names only a plain identifier, so what
    // it pins now is the hole, the reason, and the key's absence from every
    // line.
    expect(message).toMatch(/^Migrate with: cdkd deploy '<stack>'$/m);
    expect(message).toContain('is not a plain identifier');
    expect(message).not.toContain('touch OWNED');
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-drift-paste-'));
    try {
      // The POSITIVE control first: the fixture's `$(touch OWNED)` payload,
      // bare, does create the sentinel here, so a harness that cannot start
      // bash — or a directory check that never sees anything — fails loudly
      // rather than passing.
      const control = spawnSync('bash', ['-c', 'cdkd() { :; }; Stack: $(touch OWNED)'], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(control.error, 'bash did not start').toBeUndefined();
      expect(readdirSync(dir), 'the control payload did not run').toContain('OWNED');
      rmSync(join(dir, 'OWNED'));

      for (const seg of segments) {
        const r = spawnSync('bash', ['-c', `cdkd() { :; }; ${seg}`], { cwd: dir, encoding: 'utf8' });
        expect(r.error, seg).toBeUndefined();
        expect(readdirSync(dir), seg).not.toContain('OWNED');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

});

describe('cdkd drift carries the account flags on its malformed-record pointers (go-to-k/cdkd#4159)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    errorSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => ({}) });
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const healthy = () => ({
    physicalId: 'b',
    resourceType: 'AWS::S3::Bucket',
    properties: { BucketName: 'b' },
  });
  /**
   * One record per site of `runDriftForStack`, each malformed where that site
   * looks. FACTORIES: the repair mode mutates the record it is handed, so a
   * shared literal would reach the next case already repaired.
   */
  const SITES: ReadonlyArray<readonly [string, () => unknown]> = [
    ['the resources bag', () => 'abcdef'],
    ['a resource row', () => ({ HealthyBucket: healthy(), BrokenRow: null })],
    [
      "a row's properties map",
      () => ({ HealthyBucket: healthy(), Torn: { ...healthy(), properties: 'x' } }),
    ],
  ];
  const SHOW = 'cdkd state show TestStack --stack-region us-east-1 --json';
  // `test-bucket` is the module mock's resolved bucket: the RESOLVED value
  // rides, not the raw flag (which these runs do not pass).
  const FLAGS = '--profile prod --state-bucket test-bucket --state-prefix team-a';

  function load(make: () => unknown): void {
    const resources = make();
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce({
      state: {
        version: 2,
        stackName: 'TestStack',
        region: 'us-east-1',
        resources: resources as StackState['resources'],
        outputs: {},
        lastModified: 0,
      },
      etag: '"etag-1"',
    });
  }
  const warned = (): string => warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
  const refused = (): string => errorSpy.mock.calls.map((c) => String(c[0])).join('\n');

  for (const [site, resources] of SITES) {
    it(`repair mode, ${site}: the warning's inspect command carries the flags`, async () => {
      load(resources);
      await runDrift(['TestStack', '--profile', 'prod', '--state-prefix', 'team-a']);
      expect(warned()).toContain(`${SHOW} ${FLAGS}`);
    });

    it(`refuse mode, ${site}: the refusal's inspect command carries the flags`, async () => {
      load(resources);
      const { error } = await runDrift([
        'TestStack',
        '--accept',
        '--yes',
        '--profile',
        'prod',
        '--state-prefix',
        'team-a',
      ]);
      expect(error).toBeDefined();
      expect(refused()).toContain(`${SHOW} ${FLAGS}`);
      expect(mockSaveState).not.toHaveBeenCalled();
    });

    it(`refuse-mode CONTROL, ${site}: with no --profile / --state-prefix only the resolved bucket rides`, async () => {
      load(resources);
      const { error } = await runDrift(['TestStack', '--accept', '--yes']);
      expect(error).toBeDefined();
      expect(refused()).toContain(`${SHOW} --state-bucket test-bucket`);
      expect(refused()).not.toContain('--profile');
      expect(refused()).not.toContain('--state-prefix');
    });

    it(`CONTROL, ${site}: with no --profile / --state-prefix only the resolved bucket rides`, async () => {
      load(resources);
      await runDrift(['TestStack']);
      expect(warned()).toContain(`${SHOW} --state-bucket test-bucket`);
      expect(warned()).not.toContain('--profile');
      expect(warned()).not.toContain('--state-prefix');
    });
  }
});

describe('cdkd drift --revert writes the secret send attestation away before it sends (go-to-k/cdkd#6824)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const TOKEN = '{{resolve:secretsmanager:db:SecretString:password::}}';
  const V1 = 'a1b2c3d4-0000-1111-2222-333333333333';

  beforeEach(() => {
    mockGetState.mockReset();
    mockListStacks.mockReset();
    mockVerifyBucketExists.mockReset().mockResolvedValue(undefined);
    mockSaveState.mockReset().mockResolvedValue('"etag-2"');
    mockAcquireLock.mockReset().mockResolvedValue(true);
    mockReleaseLock.mockReset().mockResolvedValue(undefined);
    mockRegistryGetProvider.mockReset();
    mockRegistryShouldSkip.mockReset().mockReturnValue(false);
    mockCcReadCurrentState.mockReset().mockResolvedValue(undefined);
    mockReadOnlyPropertyPaths.mockReset().mockResolvedValue(undefined);
    mockIamSend.mockReset();
    errorSpy.mockReset();
    warnSpy.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  const attested = (): ResourceState => ({
    ...makeResource({
      physicalId: 'phys-lb',
      resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
      properties: { LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '60' }] },
    }),
    referenceProvenance: {
      [TOKEN]: { region: 'us-east-1', versions: [V1], versionsSent: true },
    },
  });
  const AWS_NOW = { LoadBalancerAttributes: [{ Key: 'idle_timeout.timeout_seconds', Value: '90' }] };

  const revert = async (): Promise<{ update: ReturnType<typeof vi.fn>; output: string }> => {
    mockListStacks.mockResolvedValueOnce([{ stackName: 'TestStack', region: 'us-east-1' }]);
    mockGetState.mockResolvedValueOnce(makeState({ Lb: attested() }));
    const update = vi.fn(async () => ({ physicalId: 'phys-lb', wasReplaced: false }));
    mockRegistryGetProvider.mockReturnValue({ readCurrentState: async () => AWS_NOW, update });
    const { output } = await runDrift(['TestStack', '--revert', '--yes']).catch(
      (e: unknown) => ({ output: String(e) })
    );
    return { update, output };
  };

  it('persists the record without the attestation BEFORE the update', async () => {
    const order: string[] = [];
    mockSaveState.mockImplementation(async () => {
      order.push('save');
      return '"etag-2"';
    });
    const { update } = await revert();
    expect(update).toHaveBeenCalledTimes(1);
    const persisted = mockSaveState.mock.calls[0]![2] as StackState;
    expect(persisted.resources['Lb']!.referenceProvenance![TOKEN]).toEqual({
      region: 'us-east-1',
      versions: [V1],
    });
    expect(order[0]).toBe('save');
    expect(mockSaveState.mock.invocationCallOrder[0]!).toBeLessThan(
      update.mock.invocationCallOrder[0]!
    );
  });

  it('a failed write-ahead reverts nothing and names the cause', async () => {
    mockSaveState.mockRejectedValueOnce(new Error('PreconditionFailed'));
    const { update, output } = await revert();
    expect(update).not.toHaveBeenCalled();
    const logged = errorSpy.mock.calls.map((c) => String(c[0])).join('\n') + output;
    expect(logged).toContain('nothing reverted');
    // Counted as its own failure: no AWS update ran, so none is reported as one.
    expect(logged).toContain('Nothing was reverted for TestStack (us-east-1)');
    expect(logged).not.toContain('AWS update failure');
  });
});
