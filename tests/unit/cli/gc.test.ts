import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockS3Send, mockStsSend, mockEcrSend, mockQuestion, stateBackendMocks, loggerMocks } =
  vi.hoisted(() => ({
    mockS3Send: vi.fn(),
    mockStsSend: vi.fn(),
    mockEcrSend: vi.fn(),
    mockQuestion: vi.fn(),
    stateBackendMocks: {
      getRawObject: vi.fn(),
      listRawKeys: vi.fn(),
      // Issue #2052: gc now also sweeps the STATE bucket's abandoned
      // custom-resource response placeholders, on EVERY run. Defaulted to
      // "none" here so this suite keeps measuring the asset paths; the sweep's
      // own matrix lives in `gc-custom-resource-responses.test.ts`.
      listRawObjects: vi.fn(),
      deleteRawObjects: vi.fn(),
      purgeNoncurrentVersions: vi.fn(async () => undefined),
    },
    // Hoisted rather than created per `getLogger()` call so what gc PRINTS is
    // assertable: the not-opted-in message is the whole user-visible outcome of
    // the marker probe (issue #1995), and a fresh spy per call cannot see it.
    loggerMocks: {
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  }));

vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => null),
  writeGcMarker: vi.fn(async () => ({ etag: '"gc-marker"' })),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    ...loggerMocks,
    child: () => loggerMocks,
  }),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return { send: mockS3Send, destroy: vi.fn() };
    },
    get sts() {
      return { send: mockStsSend, destroy: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => stateBackendMocks),
}));

// Same treatment for the S3 client: the command classes stay real (the
// `instanceof` assertions depend on them), but the CLIENT is replaced so the
// region it is constructed with is assertable (issue #1995 — this client backs
// the bootstrap-marker read, and SDK endpoint resolution is case-sensitive).
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: mockS3Send, destroy: vi.fn() })),
  };
});

// Keep the real command classes (DescribeImagesCommand etc.) so
// constructor-name assertions work; only the client is replaced.
vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
  };
});

// Let action errors propagate to parseAsync instead of process.exit-ing, so
// the refusal paths are assertable. Every other export stays real (CdkdError,
// normalizeAwsError are consumed by the code under test).
vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return {
    ...actual,
    withErrorHandling: <Args extends unknown[]>(fn: (...args: Args) => Promise<void> | void) => fn,
  };
});

// The interactive y/N prompt (only reached without --yes on a TTY stdin).
vi.mock('node:readline/promises', () => ({
  default: {
    createInterface: () => ({ question: mockQuestion, close: vi.fn() }),
  },
}));

import { ListObjectsV2Command, DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { DescribeImagesCommand, BatchDeleteImageCommand, ECRClient } from '@aws-sdk/client-ecr';
import {
  createGcCommand,
  parseOlderThan,
  collectAssetReferences,
  type AssetReferences,
} from '../../../src/cli/commands/gc.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import {
  PASTE_PAYLOADS,
  expectOnlyDisplayResidual,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { applyRoleArnIfSet } from '../../../src/utils/role-arn.js';
import { derivePartitionAndUrlSuffix, PARTITION_TABLE } from '../../../src/utils/aws-partition.js';
import {
  ECR_REGISTRY_HOST_FORMS,
  parseEcrRegistryHost,
} from '../../../src/utils/ecr-uri.js';
import type { BootstrapMarker } from '../../../src/assets/asset-storage.js';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const MARKER_KEY = `cdkd-bootstrap/${REGION}.json`;
// Deliberately NOT the `cdkd-assets-{acct}-{region}` naming convention: gc
// must take names from the marker, never recompute them (#1011 custom-name
// compatibility).
const ASSET_BUCKET = 'my-custom-asset-bucket';
const CONTAINER_REPO = 'my-custom-container-repo';
const MARKER_BODY = JSON.stringify({
  assetBucket: ASSET_BUCKET,
  containerRepo: CONTAINER_REPO,
  assetSupportVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
});

const STATE_KEY = `cdkd/MyStack/${REGION}/state.json`;
const PREFIXED_STATE_KEY = `custom-prefix/PrefixedStack/${REGION}/state.json`;

const REF_DIGEST = `sha256:${'a'.repeat(64)}`;
const GARBAGE_DIGEST = `sha256:${'b'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'c'.repeat(64)}`;
const TAG_ONLY_DIGEST = `sha256:${'d'.repeat(64)}`;
const MULTI_TAG_DIGEST = `sha256:${'e'.repeat(64)}`;
const COMBO_DIGEST = `sha256:${'f'.repeat(64)}`;

// Content-addressed keys for the comma-joined-URI belt-and-braces pass:
// two s3:// URIs joined by a comma yield ONE over-long URL capture, so
// only the name-independent `<sha256>.<ext>` pass protects them.
const HASH_KEY_A = `${'1'.repeat(64)}.zip`;
const HASH_KEY_B = `${'2'.repeat(64)}.zip`;

// Fn::Base64-resolved UserData carrying an s3:// reference — collected via
// the one-level base64 decode pass.
const USERDATA_B64 = Buffer.from(
  `#!/bin/bash\naws s3 cp s3://my-custom-asset-bucket/ref-userdata.sh /tmp/boot.sh\n`,
  'utf8'
).toString('base64');

// Older than the 30d default cutoff vs. brand new.
const OLD = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
const NEW = new Date();

/**
 * Default main-stack state: every reference SHAPE the extractor must
 * understand, spread across properties / observedProperties / attributes /
 * outputs.
 */
const STATE_BODY = JSON.stringify({
  version: 8,
  stackName: 'MyStack',
  region: REGION,
  resources: {
    Fn: {
      physicalId: 'fn',
      resourceType: 'AWS::Lambda::Function',
      properties: {
        Code: { S3Bucket: ASSET_BUCKET, S3Key: 'ref-pair.zip' },
        Environment: {
          Variables: {
            ASSET_URI: `s3://${ASSET_BUCKET}/ref-s3uri.zip`,
            SIGNED_URL: `https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com/ref-query.zip?X-Amz-Signature=abc`,
          },
        },
      },
      observedProperties: {
        PathStyle: `https://s3.${REGION}.amazonaws.com/${ASSET_BUCKET}/ref-path.zip`,
      },
      attributes: {},
      dependencies: [],
    },
    Container: {
      physicalId: 'container-fn',
      resourceType: 'AWS::Lambda::Function',
      properties: {
        Code: {
          ImageUri: `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:ref-tag`,
        },
      },
      attributes: {
        ResolvedImageUri: `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}@${REF_DIGEST}`,
      },
      dependencies: [],
    },
    Api: {
      physicalId: 'rest-api',
      resourceType: 'AWS::ApiGateway::RestApi',
      properties: {
        // `{Bucket, Key}` location shape (SpecRestApi / ApiDefinition.fromAsset,
        // SFN DefinitionS3Location) — the generalized any-value-matches-bucket
        // pair collection must protect this (review blocker on PR #1022).
        BodyS3Location: { Bucket: ASSET_BUCKET, Key: 'ref-bucketkey.json' },
      },
      attributes: {},
      dependencies: [],
    },
    Instance: {
      physicalId: 'i-userdata',
      resourceType: 'AWS::EC2::Instance',
      properties: {
        // Fn::Base64-resolved UserData — reference inside the encoded text.
        UserData: USERDATA_B64,
        // Comma-joined URIs: the URL capture over-runs the comma, so only
        // the content-hash pass protects the two real keys.
        BootAssets: `s3://${ASSET_BUCKET}/${HASH_KEY_A},s3://${ASSET_BUCKET}/${HASH_KEY_B}`,
      },
      attributes: {},
      dependencies: [],
    },
    MultiTagImage: {
      physicalId: 'multi-tag-fn',
      resourceType: 'AWS::Lambda::Function',
      properties: {
        // Only ONE of the image's tags is referenced — the image must be
        // kept (tags.some semantics).
        Code: {
          ImageUri: `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:ref-tag-multi`,
        },
      },
      attributes: {
        // Combined `:tag@sha256:digest` URI — both captures collected.
        ComboUri: `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:combo-tag@${COMBO_DIGEST}`,
      },
      dependencies: [],
    },
  },
  outputs: {
    TemplateUrl: `https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com/ref-output.json`,
  },
  lastModified: Date.now(),
});

/** State deployed under a custom --state-prefix — must still protect refs. */
const PREFIXED_STATE_BODY = JSON.stringify({
  version: 8,
  stackName: 'PrefixedStack',
  region: REGION,
  resources: {
    Fn: {
      physicalId: 'fn2',
      resourceType: 'AWS::Lambda::Function',
      properties: { Code: { S3Bucket: ASSET_BUCKET, S3Key: 'ref-prefixed.zip' } },
      attributes: {},
      dependencies: [],
    },
  },
  outputs: {},
  lastModified: Date.now(),
});

/** Every key the default STATE fixtures reference — all OLD in the bucket. */
const REFERENCED_KEYS = [
  'ref-pair.zip',
  'ref-s3uri.zip',
  'ref-query.zip',
  'ref-path.zip',
  'ref-output.json',
  'ref-prefixed.zip',
  'ref-bucketkey.json',
  'ref-userdata.sh',
  HASH_KEY_A,
  HASH_KEY_B,
];

async function runGc(extraArgs: string[] = []): Promise<void> {
  await runGcInRegion(REGION, extraArgs);
}

async function runGcInRegion(region: string, extraArgs: string[] = []): Promise<void> {
  const cmd = createGcCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['--region', region, ...extraArgs], { from: 'user' });
}

function s3CommandNames(): string[] {
  return mockS3Send.mock.calls.map((c) => (c[0] as object).constructor.name);
}

function s3Inputs(commandName: string): Record<string, unknown>[] {
  return mockS3Send.mock.calls
    .filter((c) => (c[0] as object).constructor.name === commandName)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

function ecrInputs(commandName: string): Record<string, unknown>[] {
  return mockEcrSend.mock.calls
    .filter((c) => (c[0] as object).constructor.name === commandName)
    .map((c) => (c[0] as { input: Record<string, unknown> }).input);
}

function deletedS3Keys(): string[] {
  return s3Inputs(DeleteObjectsCommand.name).flatMap((input) =>
    ((input['Delete'] as { Objects: { Key: string }[] }).Objects ?? []).map((o) => o.Key)
  );
}

function deletedDigests(): string[] {
  return ecrInputs(BatchDeleteImageCommand.name).flatMap((input) =>
    (input['imageIds'] as { imageDigest: string }[]).map((i) => i.imageDigest)
  );
}

function expectNothingDeleted(): void {
  expect(s3CommandNames()).not.toContain(DeleteObjectsCommand.name);
  expect(ecrInputs(BatchDeleteImageCommand.name)).toHaveLength(0);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockStsSend.mockResolvedValue({ Account: ACCOUNT });
  // Issue #2052 — no abandoned response placeholders by default.
  stateBackendMocks.listRawObjects.mockImplementation(async (prefix: string) =>
    prefix === ''
      ? (((await stateBackendMocks.listRawKeys('')) ?? []) as string[]).map((key) => ({
          key,
          lastModified: new Date(0),
          size: 1,
          etag: '"e"',
        }))
      : []
  );
  stateBackendMocks.deleteRawObjects.mockResolvedValue(undefined);

  // Default scripting: marker present, two state files (default + custom
  // prefix), no locks; asset bucket holds every referenced key (all OLD)
  // plus one old garbage object and one new garbage object; the repo holds
  // referenced images (by tag and by digest), one old garbage image, and
  // one new garbage image.
  stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
    if (key === MARKER_KEY) return MARKER_BODY;
    if (key === STATE_KEY) return STATE_BODY;
    if (key === PREFIXED_STATE_KEY) return PREFIXED_STATE_BODY;
    return null;
  });
  stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
    if (prefix === '') return [MARKER_KEY, STATE_KEY, PREFIXED_STATE_KEY];
    return [];
  });
  mockS3Send.mockImplementation(async (command: object) => {
    if (command instanceof ListObjectsV2Command) {
      return {
        Contents: [
          ...REFERENCED_KEYS.map((key) => ({ Key: key, Size: 100, LastModified: OLD })),
          { Key: 'garbage-old.zip', Size: 2048, LastModified: OLD },
          { Key: 'garbage-new.zip', Size: 512, LastModified: NEW },
        ],
        IsTruncated: false,
      };
    }
    return {};
  });
  mockEcrSend.mockImplementation(async (command: object) => {
    if (command instanceof DescribeImagesCommand) {
      return {
        imageDetails: [
          {
            imageDigest: TAG_ONLY_DIGEST,
            imageTags: ['ref-tag'],
            imageSizeInBytes: 1000,
            imagePushedAt: OLD,
          },
          { imageDigest: REF_DIGEST, imageSizeInBytes: 1000, imagePushedAt: OLD },
          {
            // Only 'ref-tag-multi' is referenced; 'unref-tag' is not — the
            // image must be KEPT (tags.some, not tags.every).
            imageDigest: MULTI_TAG_DIGEST,
            imageTags: ['ref-tag-multi', 'unref-tag'],
            imageSizeInBytes: 1000,
            imagePushedAt: OLD,
          },
          {
            // Referenced via the combined `:combo-tag@sha256:...` URI.
            imageDigest: COMBO_DIGEST,
            imageTags: ['combo-tag'],
            imageSizeInBytes: 1000,
            imagePushedAt: OLD,
          },
          {
            imageDigest: GARBAGE_DIGEST,
            imageTags: ['garbage-tag'],
            imageSizeInBytes: 4096,
            imagePushedAt: OLD,
          },
          { imageDigest: NEW_DIGEST, imageTags: ['new-tag'], imageSizeInBytes: 1, imagePushedAt: NEW },
        ],
      };
    }
    return {};
  });
});

/**
 * Marker + single-string collector shared by the reference-matcher suites
 * (issues #1781 / #1847). Hoisted rather than spelled once per describe: two
 * copies of the same fixture drift, and both suites assert against the SAME
 * matchers, so they must be reading the same marker.
 */
const MARKER: BootstrapMarker = {
  assetBucket: ASSET_BUCKET,
  containerRepo: CONTAINER_REPO,
  assetSupportVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
};

/** Collect references out of ONE string, as a state document would carry it. */
function collect(value: string): AssetReferences {
  const refs: AssetReferences = {
    s3Keys: new Set(),
    imageTags: new Set(),
    imageDigests: new Set(),
  };
  collectAssetReferences({ SomeProperty: value }, MARKER, refs);
  return refs;
}

describe('cdkd gc', () => {
  it('deletes only unreferenced+old objects/images; referenced or recent ones are kept', async () => {
    await runGc(['--yes']);

    // S3: only the old, unreferenced object goes. Every reference shape
    // (S3Bucket/S3Key pair, s3:// URI, https virtual-hosted URL with query
    // string stripped, https path-style URL, outputs URL, custom
    // --state-prefix state file) protected its key.
    expect(deletedS3Keys()).toEqual(['garbage-old.zip']);

    // ECR: only the old, unreferenced image goes — tag-referenced and
    // digest-referenced images stay, as does the too-new one.
    expect(deletedDigests()).toEqual([GARBAGE_DIGEST]);
  });

  it('reads bucket/repo names from the marker, never the naming convention', async () => {
    await runGc(['--yes']);

    for (const input of [...s3Inputs(ListObjectsV2Command.name), ...s3Inputs(DeleteObjectsCommand.name)]) {
      expect(input['Bucket']).toBe(ASSET_BUCKET);
    }
    for (const input of [
      ...ecrInputs(DescribeImagesCommand.name),
      ...ecrInputs(BatchDeleteImageCommand.name),
    ]) {
      expect(input['repositoryName']).toBe(CONTAINER_REPO);
    }
  });

  it('passes ExpectedBucketOwner on every S3 call against the asset bucket', async () => {
    await runGc(['--yes']);

    for (const name of [ListObjectsV2Command.name, DeleteObjectsCommand.name]) {
      const inputs = s3Inputs(name);
      expect(inputs.length).toBeGreaterThan(0);
      for (const input of inputs) {
        expect(input['ExpectedBucketOwner']).toBe(ACCOUNT);
      }
    }
  });

  it('is a friendly no-op when the region has no bootstrap marker', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);

    // No --yes on purpose: the early return must fire before any prompt.
    await runGc();

    expect(s3CommandNames()).not.toContain(ListObjectsV2Command.name);
    expect(mockEcrSend).not.toHaveBeenCalled();
    expect(mockQuestion).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('is a friendly no-op when the state bucket itself does not exist', async () => {
    stateBackendMocks.getRawObject.mockRejectedValue(
      Object.assign(new Error('The specified bucket does not exist'), { name: 'NoSuchBucket' })
    );

    await runGc();

    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEcrSend).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('aborts when any stack holds a lock, naming the locked stack', async () => {
    stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
      if (prefix === '')
        return [MARKER_KEY, STATE_KEY, `cdkd/LockedStack/${REGION}/lock.json`];
      return [];
    });

    await expect(runGc(['--yes'])).rejects.toThrow(/LockedStack \(us-east-1\)/);
    await expect(runGc(['--yes'])).rejects.toThrow(/force-unlock/);
    expect(s3CommandNames()).not.toContain(ListObjectsV2Command.name);
    expectNothingDeleted();
  });

  it('aborts the whole run when a state file fails to JSON-parse', async () => {
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      if (key === STATE_KEY) return 'this is { not json';
      return PREFIXED_STATE_BODY;
    });

    await expect(runGc(['--yes'])).rejects.toThrow(/not valid JSON/);
    expect(s3CommandNames()).not.toContain(ListObjectsV2Command.name);
    expectNothingDeleted();
  });

  it('names no byte of the corrupt state body in the abort or its cause chain (issue #5247)', async () => {
    const body = '{"password":hunter2SECRET,"x":1}';
    // Premise: V8 itself quotes the token for this body.
    let v8: unknown;
    try {
      JSON.parse(body);
    } catch (e) {
      v8 = e;
    }
    expect((v8 as Error).message).toContain('hunter2');

    stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
      if (key === MARKER_KEY) return MARKER_BODY;
      if (key === STATE_KEY) return body;
      return PREFIXED_STATE_BODY;
    });

    const caught = await runGc(['--yes']).catch((e: unknown) => e);
    expect((caught as Error).message).toMatch(/not valid JSON/);
    const chain: string[] = [];
    for (let e: unknown = caught; e instanceof Error; e = e.cause) {
      chain.push(e.message, String(e.stack));
    }
    expect(chain.join('\n')).not.toContain('hunter2');
    // V8's text is at `debug` and nowhere louder: a `debug` -> `warn` slip
    // would print it at default verbosity.
    const logged = (fn: { mock: { calls: unknown[][] } }): string =>
      fn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged(loggerMocks.debug)).toContain('hunter2');
    for (const fn of [loggerMocks.info, loggerMocks.warn, loggerMocks.error]) {
      expect(logged(fn)).not.toContain('hunter2');
    }
  });

  describe('European Sovereign Cloud state keys (issue #2001)', () => {
    // The downstream half of the `REGION_SEGMENT` widening. `gc` does not just
    // DISPLAY the described key — the corrupt-state abort builds a recovery
    // COMMAND out of it — so this is where the "which way does the mismatch
    // fail" audit becomes executable. Pre-fix `describeStateKey` reported the
    // region AS the stack name for this partition, and the hint named a stack
    // that does not exist.
    const EUSC_STATE_KEY = 'cdkd/PaymentsApi/eusc-de-east-1/state.json';

    it('builds the recovery hint from the DEPTH rule, not the shape heuristic', async () => {
      // The eusc case below fences the {2,4} widening; this one fences the
      // prefix threading, which the widening cannot substitute for. A legacy
      // `cdkd/demo-app-1/state.json` is read as `cdkd (demo-app-1)` by the
      // shape heuristic, so the hint would name `cdkd` as the stack and
      // `demo-app-1` as its region -- wrong in both arguments.
      const LEGACY_KEY = 'cdkd/demo-app-1/state.json';
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, LEGACY_KEY];
        return [];
      });
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === MARKER_KEY) return MARKER_BODY;
        if (key === LEGACY_KEY) return 'this is { not json';
        return null;
      });

      let message = '';
      try {
        await runGc(['--yes']);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/cdkd state show demo-app-1/);
      expect(message).not.toMatch(/--stack-region demo-app-1/);
      expectNothingDeleted();
    });

    it('names the stack and its region in the corrupt-state recovery hint', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, EUSC_STATE_KEY];
        return [];
      });
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === MARKER_KEY) return MARKER_BODY;
        if (key === EUSC_STATE_KEY) return 'this is { not json';
        return null;
      });

      // Both halves matter: the stack name AND the --stack-region flag. Pre-fix
      // the hint was `cdkd state show eusc-de-east-1` with no flag at all.
      await expect(runGc(['--yes'])).rejects.toThrow(
        /cdkd state show PaymentsApi --stack-region eusc-de-east-1/
      );
      expectNothingDeleted();
    });

    it('names the stack, not the region, in the lock-guard listing', async () => {
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '')
          return [MARKER_KEY, STATE_KEY, 'cdkd/LockedStack/eusc-de-east-1/lock.json'];
        return [];
      });

      await expect(runGc(['--yes'])).rejects.toThrow(/LockedStack \(eusc-de-east-1\)/);
      expectNothingDeleted();
    });

    it('does not read a LEGACY region-shaped stack name as a region in that listing', async () => {
      // The case above cannot pin the prefix THREADING, because a
      // region-shaped region segment is one the depth rule and the shape
      // heuristic agree on -- drop the prefix argument at the call site and it
      // stays green. A legacy region-less key whose stack is named
      // `demo-app-1` is where the two disagree, so this is the case that goes
      // red if the threading is ever removed.
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, STATE_KEY, 'cdkd/demo-app-1/lock.json'];
        return [];
      });

      let message = '';
      try {
        await runGc(['--yes']);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/demo-app-1/);
      // Without the threading the descriptor is `cdkd (demo-app-1)` -- the
      // state PREFIX reported as the stack name.
      expect(message).not.toMatch(/cdkd \(demo-app-1\)/);
      expectNothingDeleted();
    });

    // Issue go-to-k/cdkd#3179 section C. This listing is what an operator reads
    // while deciding whether a lock is stale, and BOTH halves of each row come
    // off an S3 key nobody validated: the rendered `stack (region)` and the raw
    // key in brackets beside it. Guarding one and not the other is inert — the
    // same planted escape reaches the same terminal line either way.
    it('sanitises BOTH the descriptor and the bracketed key in the lock listing', async () => {
      const ESC = String.fromCharCode(27);
      const CR = String.fromCharCode(13);
      const planted = `cdkd/Prod${ESC}[2K${CR}Safe/${REGION}/lock.json`;
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, STATE_KEY, planted];
        return [];
      });

      let message = '';
      try {
        await runGc(['--yes']);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message, 'precondition: the lock guard fired').toMatch(/hold an active lock/);
      // Pin the planted ROW verbatim, which is three properties at once and is
      // what the first revision of this case got wrong twice over. It asserted
      // `not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/)` over the WHOLE
      // message: that class excludes `\x0d`, so the CARRIAGE RETURN its own
      // comment named was never watched (only the ESC kept it alive), and
      // being message-wide it could not see WHICH row carried a survivor.
      // It also pinned no BOUNDARY, so swapping `displayIdent` for
      // `displaySafe` — sanitised but unquoted, the state section A of the
      // issue is about — kept it green.
      const row = message.split('\n').find((l) => l.includes('Prod'));
      expect(row, 'the planted row is missing from the refusal entirely').toBeDefined();
      expect(row).toBe(
        '  - "Prod [2K Safe" (us-east-1)  ["cdkd/Prod [2K Safe/us-east-1/lock.json"]'
      );
      expectNothingDeleted();
    });
  });

  // Issue go-to-k/cdkd#3179 section C, and the reason these live HERE rather
  // than beside `isPasteableIdent`: the unit suite for that helper exercises a
  // hand-written copy of this call site's logic, so it cannot see the wiring.
  // `const pasteable = true;` at the production site passes that suite in full.
  // These cases go through `runGc`.
  describe('the corrupt-state hint never pastes an attacker-chosen name', () => {
    const corruptBody = 'not json at all';

    async function messageFor(
      stackSegment: string,
      layout: 'regional' | 'legacy' = 'regional',
      opts: { keyPrefix?: string; profile?: string } = {}
    ) {
      const keyPrefix = opts.keyPrefix ?? 'cdkd';
      // `legacy` is the region-less `{prefix}/{stack}/state.json` shape, which
      // takes the OTHER arm of the hint (`cdkd state show <stack>`, no
      // `--stack-region`). Without it that arm is exercised only by this
      // file's hand-written copy of the logic, never through `runGc`.
      const key =
        layout === 'legacy'
          ? `${keyPrefix}/${stackSegment}/state.json`
          : `${keyPrefix}/${stackSegment}/${REGION}/state.json`;
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, key];
        return [];
      });
      stateBackendMocks.getRawObject.mockImplementation(async (k: string) => {
        if (k === MARKER_KEY) return MARKER_BODY;
        if (k === key) return corruptBody;
        // `null`, not a body: that is what the real backend answers for a key
        // it does not hold, and `gc/scan.ts` branches on it.
        return null;
      });
      try {
        // Two literal calls, not a spread: the operand-count fence reads literal
        // argv arrays (`commander-parse-from-user-convention.test.ts`).
        if (opts.profile === undefined) await runGc(['--yes']);
        else await runGc(['--yes', '--profile', opts.profile]);
      } catch (error) {
        return (error as Error).message;
      }
      return '';
    }

    for (const [label, segment] of [
      ['command substitution', '$(whoami)'],
      ['shell metacharacters', 'A;curl+evil.sh|sh'],
      ['a leading flag', '--state-bucket=attacker'],
      ['a leading tilde', '~root'],
    ] as const) {
      it(`withholds the command for ${label}`, async () => {
        const message = await messageFor(segment);
        expect(message, 'precondition: the corrupt-state abort fired').toMatch(/not valid JSON/);
        expect(
          message,
          'a command carrying the planted segment was handed to the operator'
        ).not.toMatch(/cdkd state show/);
        expect(message).toMatch(/not safe to paste/);
        // Withheld means NO labelled line either -- not a line with a hole the
        // operator fills from the KEY this message also prints.
        expect(message).not.toMatch(/^Inspect it with: /m);
      });
    }

    it('still offers the command for an ordinary stack name', async () => {
      // The control. Without it every assertion above is satisfied by a site
      // that never offers a command at all.
      const message = await messageFor('MyStack');
      // On a LABELLED LINE of its own since go-to-k/cdkd#3436's fold-in, not
      // inside the sentence's `'...'`. The sentence points at it instead.
      expect(message).toMatch(
        /^Inspect it with: cdkd state show MyStack --stack-region \S+ --state-bucket cdkd-state-123456789012$/m
      );
      expect(message).toContain('see the command below');
      expect(message).not.toMatch(/not safe to paste/);
      // Nothing runnable left in prose. This message also carries an
      // apostrophe earlier on (`this file's references`), which is the
      // quote-parity flip go-to-k/cdkd#3436 records as its shape C — a command
      // in a prose `'...'` span here is not merely untidy.
      expect(message).not.toMatch(/'cdkd state show[^']*'/);
    });

    it('pastes an inert NAMED command, and only display residuals for a withheld key, through the REAL renderer', async () => {
      // The paste fence for THIS site, rendered by `runGc` itself rather than
      // by a synthetic copy of its message: the ordinary name (the command is
      // NAMED, and nothing may run) and each payload family (the command is
      // WITHHELD and the KEY is still displayed in prose, so the per-block
      // criterion applies). Lines, sentences and clauses, with decoys planted
      // for every hole name — `tests/unit/utils/paste-harness.ts`. Rendered
      // one at a time: the mocks are module-level, and a `Promise.all` here
      // rendered every message from the LAST key (measured).
      const named = await messageFor('MyStack');
      const withheld: Array<{ value: string; message: string }> = [];
      for (const { value } of PASTE_PAYLOADS) withheld.push({ value, message: await messageFor(value) });
      withPasteDir((dir) => {
        expect(spansThatRun(named, dir)).toEqual([]);
        for (const { value, message } of withheld) {
          expect(message).not.toMatch(/^Inspect it with: /m);
          // Under the harness's OPERATOR_FLIP a displayed value holding `'` runs:
          // the go-to-k/cdkd#3950 residual, tracked for its fix by go-to-k/cdkd#4229.
          // The display is the whole state KEY, JSON-quoted, so the residual
          // names that exact spelling.
          expectOnlyDisplayResidual(message, dir, value, {
            displays: [JSON.stringify(`cdkd/${value}/us-east-1/state.json`)],
          });
        }
      });
    }, 120_000);

    // go-to-k/cdkd#4648: the command carries the run's `--profile`, the bucket
    // the scan read, and the prefix the record was FOUND under -- `cdkd gc`
    // takes no `--state-prefix` and lists the whole bucket, so the key is the
    // only source of the record's prefix.
    it('carries --profile, the bucket and the KEY\'s prefix (go-to-k/cdkd#4648)', async () => {
      const message = await messageFor('MyStack', 'regional', {
        keyPrefix: 'team-a',
        profile: 'prod',
      });
      expect(message).toMatch(
        new RegExp(
          `^Inspect it with: cdkd state show MyStack --stack-region ${REGION} --profile prod ` +
            '--state-bucket cdkd-state-123456789012 --state-prefix team-a$',
          'm'
        )
      );
    });

    it('a slash prefix rides, and the default prefix is omitted (go-to-k/cdkd#4648)', async () => {
      expect(await messageFor('MyStack', 'legacy', { keyPrefix: 'org/dev' })).toMatch(
        /^Inspect it with: cdkd state show MyStack --state-bucket cdkd-state-123456789012 --state-prefix org\/dev$/m
      );
      expect(await messageFor('MyStack', 'legacy')).not.toContain('--state-prefix');
    });

    it('a refused --profile is a described hole, never echoed (go-to-k/cdkd#4648)', async () => {
      const message = await messageFor('MyStack', 'regional', { profile: 'my profile' });
      expect(message).toMatch(/^Inspect it with: .* --profile '<profile>' --state-bucket cdkd-state-123456789012$/m);
      expect(message).not.toContain('my profile');
      const reason = message.indexOf("The '--profile' value this run was given is not a plain identifier");
      expect(reason).toBeGreaterThan(-1);
      expect(reason).toBeLessThan(message.indexOf('Inspect it with:'));
    });

    it('a holed KEY prefix says to take it from the key, not from a flag (go-to-k/cdkd#4648 review)', async () => {
      const message = await messageFor('MyStack', 'regional', { keyPrefix: 'pfx zq' });
      expect(message).toMatch(/^Inspect it with: .* --state-prefix '<prefix>'$/m);
      // A slash-free prefix gets the plain sentence; the segment wording is for
      // a slash prefix only (case below).
      expect(message).toContain('The state prefix of the key above is not a plain identifier');
      expect(message).not.toContain("'/'-separated part");
      expect(message).toContain("since 'cdkd gc' takes no --state-prefix");
      // Not the shared sentence: there is no `--state-prefix` value "you passed".
      expect(message).not.toContain("The '--state-prefix' value this run was given");
      expect(message).not.toContain('the shell-quoted value you passed this run');
      expect(message.indexOf('The state prefix of the key above')).toBeLessThan(
        message.indexOf('Inspect it with:')
      );
    });

    it('a holed SLASH key prefix names the failing part (go-to-k/cdkd#4648 review)', async () => {
      const message = await messageFor('MyStack', 'regional', { keyPrefix: 'org/a b' });
      expect(message).toMatch(/^Inspect it with: .* --state-prefix '<prefix>'$/m);
      expect(message).toContain(
        "The state prefix of the key above has a '/'-separated part that is not a plain identifier"
      );
    });

    it('a holed --profile keeps the shared sentence, and no prefix sentence (go-to-k/cdkd#4648 review)', async () => {
      const message = await messageFor('MyStack', 'regional', { profile: 'my profile' });
      expect(message).toContain('the shell-quoted value you passed this run');
      expect(message).not.toContain('The state prefix of the key above');
    });

    it('takes the region-less arm for a legacy key, both polarities', async () => {
      const ok = await messageFor('MyStack', 'legacy');
      expect(ok).toMatch(/^Inspect it with: cdkd state show MyStack --state-bucket cdkd-state-123456789012$/m);
      expect(ok, 'a legacy key carries no region to name').not.toMatch(/--stack-region/);
      const hostile = await messageFor('$(whoami)', 'legacy');
      expect(hostile).not.toMatch(/cdkd state show/);
      expect(hostile).toMatch(/not safe to paste/);
    });

    it('sanitises the KEY it names when no command can be offered', async () => {
      // `gc/scan.ts` renders the key through `displayIdent` in this message too.
      // Every other case here plants a control-free segment, so that call was
      // unwatched: interpolating the key raw kept them all green.
      const message = await messageFor(`Prod${String.fromCharCode(27)}[2K${String.fromCharCode(13)}Safe`);
      expect(message).toContain('State file "cdkd/Prod [2K Safe/us-east-1/state.json"');
    });
  });

  it('--dry-run prints the plan and performs zero mutations without prompting', async () => {
    await runGc(['--dry-run']);

    expect(mockQuestion).not.toHaveBeenCalled();
    expectNothingDeleted();
    // The plan was still computed (listing happened).
    expect(s3CommandNames()).toContain(ListObjectsV2Command.name);
  });

  it('declined confirmation deletes nothing', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    mockQuestion.mockResolvedValue('n');
    try {
      await runGc();
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expect(mockQuestion).toHaveBeenCalled();
    expectNothingDeleted();
  });

  it('empty answer at the prompt defaults to NO', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    mockQuestion.mockResolvedValue('');
    try {
      await runGc();
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expectNothingDeleted();
  });

  it('non-TTY stdin without --yes is a hard error, not a hang or silent delete', async () => {
    const originalIsTTY = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      await expect(runGc()).rejects.toThrow(CdkdError);
      await expect(runGc()).rejects.toThrow(/--yes/);
    } finally {
      process.stdin.isTTY = originalIsTTY;
    }

    expectNothingDeleted();
  });

  it('zero candidates is an info no-op with no prompt', async () => {
    mockS3Send.mockImplementation(async (command: object) => {
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: REFERENCED_KEYS.map((key) => ({ Key: key, Size: 100, LastModified: OLD })),
          IsTruncated: false,
        };
      }
      return {};
    });
    mockEcrSend.mockImplementation(async (command: object) => {
      if (command instanceof DescribeImagesCommand) {
        return {
          imageDetails: [
            {
              imageDigest: REF_DIGEST,
              imageTags: ['ref-tag'],
              imageSizeInBytes: 1,
              imagePushedAt: OLD,
            },
          ],
        };
      }
      return {};
    });

    // No --yes on purpose: zero candidates must not prompt.
    await runGc();

    expect(mockQuestion).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  describe('--older-than age guard', () => {
    it('honors a shorter --older-than (a 2d-old object deleted with 1d, kept with default 30d)', async () => {
      const twoDaysOld = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [{ Key: 'recent-garbage.zip', Size: 1, LastModified: twoDaysOld }],
            IsTruncated: false,
          };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async () => ({ imageDetails: [] }));

      await runGc(['--yes']); // default 30d: kept
      expectNothingDeleted();

      vi.clearAllMocks();
      mockStsSend.mockResolvedValue({ Account: ACCOUNT });
      await runGc(['--yes', '--older-than', '1d']); // 1d: deleted
      expect(deletedS3Keys()).toEqual(['recent-garbage.zip']);
    });

    it('keeps objects/images with no timestamp (treated as new)', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return { Contents: [{ Key: 'no-timestamp.zip', Size: 1 }], IsTruncated: false };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          return {
            imageDetails: [{ imageDigest: GARBAGE_DIGEST, imageTags: [], imageSizeInBytes: 1 }],
          };
        }
        return {};
      });

      await runGc(['--yes']);
      expectNothingDeleted();
    });

    it('rejects zero / negative / unitless / unknown-unit --older-than values', async () => {
      await expect(runGc(['--older-than', '0d'])).rejects.toThrow(/greater than zero/);
      await expect(runGc(['--older-than=-1d'])).rejects.toThrow(/Invalid --older-than/);
      await expect(runGc(['--older-than', '30'])).rejects.toThrow(/Invalid --older-than/);
      await expect(runGc(['--older-than', '12x'])).rejects.toThrow(/Invalid --older-than/);
      expectNothingDeleted();
    });

    it('parseOlderThan converts days and hours to milliseconds', () => {
      expect(parseOlderThan('30d')).toBe(30 * 24 * 60 * 60 * 1000);
      expect(parseOlderThan('12h')).toBe(12 * 60 * 60 * 1000);
      expect(parseOlderThan('1.5d')).toBe(1.5 * 24 * 60 * 60 * 1000);
      expect(() => parseOlderThan('5m')).toThrow(/Invalid --older-than/);
    });
  });

  describe('pagination', () => {
    it('threads ContinuationToken across ListObjectsV2 pages', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          if (command.input.ContinuationToken === undefined) {
            return {
              Contents: [{ Key: 'page1-garbage.zip', Size: 1, LastModified: OLD }],
              IsTruncated: true,
              NextContinuationToken: 'tok-1',
            };
          }
          return {
            Contents: [{ Key: 'page2-garbage.zip', Size: 1, LastModified: OLD }],
            IsTruncated: false,
          };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async () => ({ imageDetails: [] }));

      await runGc(['--yes']);

      // The plan's listing, then its re-listing under the gc marker (go-to-k/cdkd#8870).
      const listInputs = s3Inputs(ListObjectsV2Command.name);
      expect(listInputs).toHaveLength(4);
      for (const at of [0, 2]) {
        expect(listInputs[at]).not.toHaveProperty('ContinuationToken');
        expect(listInputs[at + 1]).toMatchObject({ ContinuationToken: 'tok-1' });
      }
      expect(deletedS3Keys()).toEqual(['page1-garbage.zip', 'page2-garbage.zip']);
    });

    it('threads nextToken across DescribeImages pages', async () => {
      const digest2 = `sha256:${'e'.repeat(64)}`;
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          if (command.input.nextToken === undefined) {
            return {
              imageDetails: [
                { imageDigest: GARBAGE_DIGEST, imageSizeInBytes: 1, imagePushedAt: OLD },
              ],
              nextToken: 'tok-ecr',
            };
          }
          return {
            imageDetails: [{ imageDigest: digest2, imageSizeInBytes: 1, imagePushedAt: OLD }],
          };
        }
        return {};
      });
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) return { Contents: [], IsTruncated: false };
        return {};
      });

      await runGc(['--yes']);

      // The plan's listing, then its re-listing under the gc marker (go-to-k/cdkd#8870).
      const describeInputs = ecrInputs(DescribeImagesCommand.name);
      expect(describeInputs).toHaveLength(4);
      for (const at of [0, 2]) {
        expect(describeInputs[at]).not.toHaveProperty('nextToken');
        expect(describeInputs[at + 1]).toMatchObject({ nextToken: 'tok-ecr' });
      }
      expect(deletedDigests()).toEqual([GARBAGE_DIGEST, digest2]);
    });
  });

  describe('chunked deletion', () => {
    it('chunks S3 deletes to 1,000 keys and ECR deletes to 100 image ids per call', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: Array.from({ length: 1500 }, (_, i) => ({
              Key: `garbage-${i}.zip`,
              Size: 1,
              LastModified: OLD,
            })),
            IsTruncated: false,
          };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          return {
            imageDetails: Array.from({ length: 150 }, (_, i) => ({
              imageDigest: `sha256:${String(i).padStart(64, '0')}`,
              imageSizeInBytes: 1,
              imagePushedAt: OLD,
            })),
          };
        }
        return {};
      });

      await runGc(['--yes']);

      const deleteInputs = s3Inputs(DeleteObjectsCommand.name);
      expect(deleteInputs).toHaveLength(2);
      expect((deleteInputs[0]!['Delete'] as { Objects: unknown[] }).Objects).toHaveLength(1000);
      expect((deleteInputs[1]!['Delete'] as { Objects: unknown[] }).Objects).toHaveLength(500);

      const batchInputs = ecrInputs(BatchDeleteImageCommand.name);
      expect(batchInputs).toHaveLength(2);
      expect(batchInputs[0]!['imageIds']).toHaveLength(100);
      expect(batchInputs[1]!['imageIds']).toHaveLength(50);
    });
  });

  describe('deletion failures', () => {
    it('surfaces per-key DeleteObjects Errors as a hard error', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [{ Key: 'garbage-old.zip', Size: 1, LastModified: OLD }],
            IsTruncated: false,
          };
        }
        if (command instanceof DeleteObjectsCommand) {
          return { Errors: [{ Key: 'garbage-old.zip', Code: 'AccessDenied', Message: 'denied' }] };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async () => ({ imageDetails: [] }));

      await expect(runGc(['--yes'])).rejects.toThrow(/Failed to delete 1 object/);
    });

    it('surfaces BatchDeleteImage failures as a hard error', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) return { Contents: [], IsTruncated: false };
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          return {
            imageDetails: [
              { imageDigest: GARBAGE_DIGEST, imageSizeInBytes: 1, imagePushedAt: OLD },
            ],
          };
        }
        if (command instanceof BatchDeleteImageCommand) {
          return {
            failures: [
              {
                imageId: { imageDigest: GARBAGE_DIGEST },
                failureCode: 'ImageReferencedByManifestList',
                failureReason: 'referenced',
              },
            ],
          };
        }
        return {};
      });

      await expect(runGc(['--yes'])).rejects.toThrow(/Failed to delete 1 image/);
    });
  });

  describe('asset-storage edge cases', () => {
    it('refuses a foreign asset bucket (ListObjectsV2 403)', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          throw Object.assign(new Error('Forbidden'), {
            name: 'Forbidden',
            $metadata: { httpStatusCode: 403 },
          });
        }
        return {};
      });

      await expect(runGc(['--yes'])).rejects.toThrow(/not owned by account/);
      expectNothingDeleted();
    });

    it('skips a missing asset bucket / repo idempotently', async () => {
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          throw Object.assign(new Error('NoSuchBucket'), { name: 'NoSuchBucket' });
        }
        return {};
      });
      mockEcrSend.mockImplementation(async () => {
        throw Object.assign(new Error('RepositoryNotFoundException'), {
          name: 'RepositoryNotFoundException',
        });
      });

      // Nothing to gc → info no-op, no prompt, no error.
      await runGc();

      expect(mockQuestion).not.toHaveBeenCalled();
      expectNothingDeleted();
    });
  });

  // Issue #1781: all three asset-reference matchers used to hardcode the
  // commercial `amazonaws.com` suffix, so outside that partition NOTHING
  // matched, every live asset read as UNREFERENCED, and gc DELETED it.
  // Every non-commercial assertion below is paired with a commercial
  // counter-case asserting the unchanged collection (the #1758 convention).
  describe('partition URL suffixes (issue #1781)', () => {
    // ONE region per row of the EXPORTED partition table, synthesized from the
    // row's own prefix rather than hand-written (issue #1785).
    //
    // This is the half the previous hand-written list could not do: a new arm
    // added to `PARTITION_TABLE` now arrives here on its own, so a suffix gc
    // does not match reds INSTEAD of silently deleting that partition's live
    // assets. `derivePartitionAndUrlSuffix` is still the thing under test for
    // the suffix each region resolves to — the row is only the source of the
    // region to probe, and that a probe reaches its OWN row (rather than an
    // earlier row swallowing it) is pinned by `reaches every row through the
    // public function` in `tests/unit/utils/aws-partition.test.ts`.
    const DERIVE_TABLE_PROBES = PARTITION_TABLE.map((row) => `${row.prefix}probe-1`);

    // A hand-written FLOOR of the suffixes cdkd has already written into state
    // files, asserted independently of the table.
    //
    // Deriving gc's list from `PARTITION_TABLE` propagates ADDITIONS, but it
    // also means a row edited or removed there would silently stop gc matching
    // state already written with the old suffix — the irreversible direction.
    // This literal is what makes such a removal red: the suffix has to be
    // carried over into `GC_EXTRA_URL_SUFFIXES` deliberately.
    const RECORDED_SUFFIX_FLOOR = [
      'amazonaws.com', // aws, aws-us-gov
      'amazonaws.com.cn', // aws-cn
      'amazonaws.eu', // aws-eusc
      'c2s.ic.gov', // aws-iso
      'sc2s.sgov.gov', // aws-iso-b
      'cloud.adc-e.uk', // aws-iso-e
      'csp.hci.ic.gov', // aws-iso-f
    ];

    it('collects a virtual-hosted S3 reference for every arm of the exported partition table', () => {
      // The count floor proves the loop SAW its input: an accidentally empty
      // (or filtered-to-nothing) table would otherwise pass vacuously.
      expect(DERIVE_TABLE_PROBES.length).toBeGreaterThanOrEqual(7);

      for (const region of DERIVE_TABLE_PROBES) {
        const { urlSuffix } = derivePartitionAndUrlSuffix(region);
        const refs = collect(`https://${ASSET_BUCKET}.s3.${region}.${urlSuffix}/live-asset.zip`);
        expect([...refs.s3Keys], `region ${region} (${urlSuffix})`).toEqual(['live-asset.zip']);
      }
    });

    it('still collects every suffix already recorded in state, table row or not', () => {
      for (const urlSuffix of RECORDED_SUFFIX_FLOOR) {
        const refs = collect(`https://${ASSET_BUCKET}.s3.some-region-1.${urlSuffix}/live-asset.zip`);
        expect([...refs.s3Keys], `suffix ${urlSuffix}`).toEqual(['live-asset.zip']);
      }
    });


    it('collects a path-style S3 reference outside commercial; commercial unchanged', () => {
      expect([
        ...collect(`https://s3.cn-north-1.amazonaws.com.cn/${ASSET_BUCKET}/cn-path.zip`).s3Keys,
      ]).toEqual(['cn-path.zip']);
      expect([
        ...collect(`https://s3.us-iso-east-1.c2s.ic.gov/${ASSET_BUCKET}/iso-path.zip`).s3Keys,
      ]).toEqual(['iso-path.zip']);

      // Commercial counter-case: byte-identical input still collects the key.
      expect([
        ...collect(`https://s3.${REGION}.amazonaws.com/${ASSET_BUCKET}/com-path.zip`).s3Keys,
      ]).toEqual(['com-path.zip']);
    });

    it('collects the dualstack / no-region virtual-hosted variants outside commercial', () => {
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.dualstack.cn-north-1.amazonaws.com.cn/dual.zip`)
          .s3Keys,
      ]).toEqual(['dual.zip']);
      expect([...collect(`https://${ASSET_BUCKET}.s3.amazonaws.com.cn/no-region.zip`).s3Keys]).toEqual(
        ['no-region.zip']
      );

      // Commercial counter-case.
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.dualstack.${REGION}.amazonaws.com/dual.zip`).s3Keys,
      ]).toEqual(['dual.zip']);
    });

    it('strips a query string from a non-commercial pre-signed URL; commercial unchanged', () => {
      expect([
        ...collect(
          `https://${ASSET_BUCKET}.s3.cn-north-1.amazonaws.com.cn/signed.zip?X-Amz-Signature=abc`
        ).s3Keys,
      ]).toEqual(['signed.zip']);
      expect([
        ...collect(
          `https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com/signed.zip?X-Amz-Signature=abc`
        ).s3Keys,
      ]).toEqual(['signed.zip']);
    });

    it('collects an ECR tag + digest outside commercial; commercial unchanged', () => {
      const digest = `sha256:${'9'.repeat(64)}`;

      const cn = collect(
        `${ACCOUNT}.dkr.ecr.cn-north-1.amazonaws.com.cn/${CONTAINER_REPO}:cn-tag@${digest}`
      );
      expect([...cn.imageTags]).toEqual(['cn-tag']);
      expect([...cn.imageDigests]).toEqual([digest]);

      const iso = collect(
        `${ACCOUNT}.dkr.ecr.us-isob-east-1.sc2s.sgov.gov/${CONTAINER_REPO}:iso-tag`
      );
      expect([...iso.imageTags]).toEqual(['iso-tag']);

      // Commercial counter-case: byte-identical input still collects both.
      const com = collect(
        `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:com-tag@${digest}`
      );
      expect([...com.imageTags]).toEqual(['com-tag']);
      expect([...com.imageDigests]).toEqual([digest]);
    });

    it('collects the ECR FIPS + short-form hosts outside commercial; commercial unchanged', () => {
      const digest = `sha256:${'8'.repeat(64)}`;

      // FIPS host (`dkr.ecr-fips.<region>.<urlSuffix>`) — the `us-gov-*`
      // partition's suffix is the commercial one, so the FIPS infix is the
      // ONLY thing distinguishing it and a plain `\.ecr\.` matcher misses it.
      const gov = collect(
        `${ACCOUNT}.dkr.ecr-fips.us-gov-west-1.amazonaws.com/${CONTAINER_REPO}:gov-tag`
      );
      expect([...gov.imageTags]).toEqual(['gov-tag']);

      const cnFips = collect(
        `${ACCOUNT}.dkr.ecr-fips.cn-north-1.amazonaws.com.cn/${CONTAINER_REPO}:cn-fips-tag@${digest}`
      );
      expect([...cnFips.imageTags]).toEqual(['cn-fips-tag']);
      expect([...cnFips.imageDigests]).toEqual([digest]);

      // Short-form alias (`dkr-ecr.<region>.on.aws`). Deliberately NOT routed
      // through the shared S3 suffix set — see ECR_REGISTRY_HOST.
      const short = collect(
        `${ACCOUNT}.dkr-ecr.${REGION}.on.aws/${CONTAINER_REPO}:short-tag@${digest}`
      );
      expect([...short.imageTags]).toEqual(['short-tag']);
      expect([...short.imageDigests]).toEqual([digest]);

      // Commercial counter-case on the plain host: byte-identical, unchanged.
      const com = collect(`${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:com-tag`);
      expect([...com.imageTags]).toEqual(['com-tag']);
    });

    it('collects the dual-stack FIPS host the grammar used to omit', () => {
      // `<acct>.dkr-ecr-fips.<region>.on.aws` is a real AWS registry endpoint
      // (published for the same six regions as the IPv4 FIPS form) that BOTH
      // copies of the grammar missed until they were unified (issue #1793).
      // Missing a form here reads a live image as unreferenced and DELETES it.
      const digest = `sha256:${'6'.repeat(64)}`;
      const govDual = collect(
        `${ACCOUNT}.dkr-ecr-fips.us-gov-west-1.on.aws/${CONTAINER_REPO}:gov-dual-tag@${digest}`
      );
      expect([...govDual.imageTags]).toEqual(['gov-dual-tag']);
      expect([...govDual.imageDigests]).toEqual([digest]);
    });

    it('collects an UPPER / mixed-case ECR host reference (issue #1792)', () => {
      // DNS is case-insensitive, so these name the SAME registry — and gc's
      // failure direction is the irreversible one: a missed reference reads as
      // unreferenced and the live image is DELETED. A hand-written L1 `Image`
      // property or an imported state record can carry either spelling.
      const digest = `sha256:${'5'.repeat(64)}`;
      const upper = collect(
        `${ACCOUNT}.DKR.ECR.${REGION.toUpperCase()}.AMAZONAWS.COM/${CONTAINER_REPO}:upper-tag@${digest}`
      );
      expect([...upper.imageTags]).toEqual(['upper-tag']);
      expect([...upper.imageDigests]).toEqual([digest]);

      const mixed = collect(
        `${ACCOUNT}.Dkr.Ecr.${REGION}.AmAzOnAwS.CoM/${CONTAINER_REPO}:mixed-tag`
      );
      expect([...mixed.imageTags]).toEqual(['mixed-tag']);

      const mixedDual = collect(
        `${ACCOUNT}.DKR-ECR.${REGION}.ON.AWS/${CONTAINER_REPO}:mixed-dual-tag`
      );
      expect([...mixedDual.imageTags]).toEqual(['mixed-dual-tag']);
    });

    it('collects an UPPER-cased DIGEST in the form ECR can actually match', () => {
      // The `i` flag widens `sha256:[0-9a-f]{64}` to upper-case hex too, so an
      // upper-cased digest reference starts being COLLECTED — but a collected
      // digest is compared for EXACT equality against ECR's `imageDigest`,
      // which is always lower-case. Stored verbatim it can never match, i.e.
      // it is collected and INERT and the live image is still deleted. The
      // assertion is therefore about the SPELLING, not merely about presence:
      // it must be the lower-case one ECR reports.
      const lower = `sha256:${'a'.repeat(60)}beef`;
      const upper = `SHA256:${'A'.repeat(60)}BEEF`;

      const shouted = collect(
        `${ACCOUNT}.DKR.ECR.${REGION}.AMAZONAWS.COM/${CONTAINER_REPO}@${upper}`
      );
      expect([...shouted.imageDigests]).toEqual([lower]);

      // Mixed case on the digest alone, with an all-lower host — so the arm
      // above cannot pass by way of the host fold.
      const mixedDigest = collect(
        `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}@sha256:${'A'.repeat(60)}beef`
      );
      expect([...mixedDigest.imageDigests]).toEqual([lower]);

      // Folding is idempotent on an already-canonical reference.
      const canonical = collect(
        `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}@${lower}`
      );
      expect([...canonical.imageDigests]).toEqual([lower]);

      // The TAG is deliberately NOT folded: ECR tags ARE case-sensitive, so an
      // upper-cased tag reference names a DIFFERENT tag and folding it would
      // create the mirror-image inert collection. Asserted as the shape a
      // "fold both for symmetry" regression would emit.
      const taggedUpper = collect(
        `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:Mixed-Tag`
      );
      expect([...taggedUpper.imageTags]).toEqual(['Mixed-Tag']);
    });

    // The pin issue #1793 asks for: BOTH matchers must recognize the same set of
    // host FORMS, each keeping its own suffix rule. Driven off the exported
    // table, so a form added there has to work on both sides or this reds.
    it('recognizes every form the shared grammar declares, as does the strict matcher', () => {
      expect(ECR_REGISTRY_HOST_FORMS.length).toBeGreaterThanOrEqual(4);
      for (const form of ECR_REGISTRY_HOST_FORMS) {
        // gc's LOOSE rule: the suffix need only be some partition's (or the
        // form's own fixed literal), never paired with the region.
        const suffix = form.fixedUrlSuffix ?? 'amazonaws.com';
        const tag = `form-${form.labels.replace(/[^a-z]/g, '-')}`;
        const refs = collect(
          `${ACCOUNT}.${form.labels}.${REGION}.${suffix}/${CONTAINER_REPO}:${tag}`
        );
        expect([...refs.imageTags], form.labels).toEqual([tag]);

        // The STRICT rule on the same form, with the region paired to the
        // suffix it carries. Asserted here rather than only in the ecr-uri
        // suite so the two matchers cannot drift apart form by form.
        expect(
          parseEcrRegistryHost(`${ACCOUNT}.${form.labels}.${REGION}.${suffix}/repo:${tag}`),
          form.labels
        ).toEqual({ accountId: ACCOUNT, region: REGION });
      }
    });

    it('the ECR short-form suffix does NOT leak into the S3 matchers', () => {
      // `on.aws` is an ECR-only endpoint. If it were folded into the shared
      // AWS_URL_SUFFIXES set, both S3 shapes below would start matching.
      expect([...collect(`https://${ASSET_BUCKET}.s3.${REGION}.on.aws/leak.zip`).s3Keys]).toEqual(
        []
      );
      expect([
        ...collect(`https://s3.${REGION}.on.aws/${ASSET_BUCKET}/leak.zip`).s3Keys,
      ]).toEqual([]);
    });

    it('does NOT treat a look-alike host as a cdkd asset reference', () => {
      // A foreign suffix, and a host that merely EMBEDS a real suffix without
      // ending in one. Over-matching here would only ever over-protect, but it
      // would let any string naming the bucket pin an object forever.
      const lookAlikes = [
        `https://${ASSET_BUCKET}.s3.${REGION}.example.com/lookalike.zip`,
        `https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com.evil.com/lookalike.zip`,
        `https://s3.${REGION}.example.com/${ASSET_BUCKET}/lookalike.zip`,
      ];
      for (const value of lookAlikes) {
        expect([...collect(value).s3Keys], value).toEqual([]);
      }

      // BOTH ECR outputs are asserted: a digest-only look-alike carries no
      // `:tag`, so checking `imageTags` alone would pass it unexamined.
      const digest = `sha256:${'7'.repeat(64)}`;
      const ecrLookAlikes = [
        `${ACCOUNT}.dkr.ecr.${REGION}.example.com/${CONTAINER_REPO}:lookalike-tag@${digest}`,
        `${ACCOUNT}.dkr.ecr.${REGION}.amazonaws.com.evil.com/${CONTAINER_REPO}:lookalike-tag`,
        `${ACCOUNT}.dkr.ecr.${REGION}.example.com/${CONTAINER_REPO}@${digest}`,
        `${ACCOUNT}.dkr.ecr-fips.${REGION}.example.com/${CONTAINER_REPO}:lookalike-tag`,
        `${ACCOUNT}.dkr-ecr.${REGION}.on.aws.evil.com/${CONTAINER_REPO}:lookalike-tag`,
        // The `escapeRegExp` arms. `ecrRegistryHostPattern` escapes each form's
        // labels AND its fixed suffix; unescaped, `.` matches ANY character, so
        // gc would start collecting these — over-PROTECTING, which is the safe
        // direction and therefore silent, so nothing else would ever notice.
        // Measured: with the escaping removed, both of these collect their tag
        // and digest. Asserted as the shape that REGRESSION emits.
        `${ACCOUNT}.dkrxecr.${REGION}.amazonaws.com/${CONTAINER_REPO}:lookalike-tag@${digest}`,
        `${ACCOUNT}.dkr-ecr.${REGION}.onXaws/${CONTAINER_REPO}:lookalike-tag@${digest}`,
        `${ACCOUNT}.dkr-ecr-fips.${REGION}.onXaws/${CONTAINER_REPO}:lookalike-tag`,
      ];
      for (const value of ecrLookAlikes) {
        const refs = collect(value);
        expect([...refs.imageTags], value).toEqual([]);
        expect([...refs.imageDigests], value).toEqual([]);
      }
    });

    it('keeps the live assets of a cn-north-1 stack instead of deleting them', async () => {
      // The assertion that actually protects the user: end-to-end, a state
      // file recording `amazonaws.com.cn` hosts must make gc treat those
      // objects / images as REFERENCED. Before the fix every one of them was
      // selected for deletion.
      const CN_REGION = 'cn-north-1';
      const CN_MARKER_KEY = `cdkd-bootstrap/${CN_REGION}.json`;
      const CN_STATE_KEY = `cdkd/CnStack/${CN_REGION}/state.json`;
      const CN_TAGGED_DIGEST = `sha256:${'1'.repeat(63)}a`;
      const CN_REF_DIGEST = `sha256:${'2'.repeat(63)}b`;
      const CN_GARBAGE_DIGEST = `sha256:${'3'.repeat(63)}c`;

      const CN_STATE_BODY = JSON.stringify({
        version: 8,
        stackName: 'CnStack',
        region: CN_REGION,
        resources: {
          Fn: {
            physicalId: 'fn',
            resourceType: 'AWS::Lambda::Function',
            properties: {
              Environment: {
                Variables: {
                  VIRTUAL_HOSTED: `https://${ASSET_BUCKET}.s3.${CN_REGION}.amazonaws.com.cn/cn-virtual.zip`,
                  PATH_STYLE: `https://s3.${CN_REGION}.amazonaws.com.cn/${ASSET_BUCKET}/cn-path.zip`,
                },
              },
            },
            attributes: {},
            dependencies: [],
          },
          Container: {
            physicalId: 'container-fn',
            resourceType: 'AWS::Lambda::Function',
            properties: {
              Code: {
                ImageUri: `${ACCOUNT}.dkr.ecr.${CN_REGION}.amazonaws.com.cn/${CONTAINER_REPO}:cn-tag`,
              },
            },
            attributes: {
              ResolvedImageUri: `${ACCOUNT}.dkr.ecr.${CN_REGION}.amazonaws.com.cn/${CONTAINER_REPO}@${CN_REF_DIGEST}`,
            },
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: Date.now(),
      });

      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === CN_MARKER_KEY) return MARKER_BODY;
        if (key === CN_STATE_KEY) return CN_STATE_BODY;
        return null;
      });
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [CN_MARKER_KEY, CN_STATE_KEY];
        return [];
      });
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [
              { Key: 'cn-virtual.zip', Size: 100, LastModified: OLD },
              { Key: 'cn-path.zip', Size: 100, LastModified: OLD },
              { Key: 'cn-garbage.zip', Size: 100, LastModified: OLD },
            ],
            IsTruncated: false,
          };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          return {
            imageDetails: [
              {
                imageDigest: CN_TAGGED_DIGEST,
                imageTags: ['cn-tag'],
                imageSizeInBytes: 1,
                imagePushedAt: OLD,
              },
              { imageDigest: CN_REF_DIGEST, imageSizeInBytes: 1, imagePushedAt: OLD },
              {
                imageDigest: CN_GARBAGE_DIGEST,
                imageTags: ['cn-garbage'],
                imageSizeInBytes: 1,
                imagePushedAt: OLD,
              },
            ],
          };
        }
        return {};
      });

      await runGcInRegion(CN_REGION, ['--yes']);

      // Only the genuinely unreferenced ones go; the referenced cn assets stay.
      expect(deletedS3Keys()).toEqual(['cn-garbage.zip']);
      expect(deletedDigests()).toEqual([CN_GARBAGE_DIGEST]);
    });

    it('keeps a live image referenced by an UPPER-cased / dual-stack-FIPS host', async () => {
      // The end-to-end twin of the collect()-level #1792 / #1793 arms above, in
      // the same shape as the cn-north-1 test: what this change actually has to
      // guarantee is that `cdkd gc` does NOT delete these images, and a
      // collection assertion cannot say that — the digest arm one describe up is
      // exactly the case where a reference WAS collected and the image was
      // deleted anyway. So the assertion here is `BatchDeleteImage`'s payload.
      const WIDE_STATE_KEY = `cdkd/WideStack/${REGION}/state.json`;
      // Referenced through an UPPER-cased plain host (issue #1792), by TAG.
      const WIDE_TAG_DIGEST = `sha256:${'4'.repeat(63)}a`;
      // Referenced through a dual-stack FIPS host (issue #1793), by DIGEST —
      // and the reference is spelled in UPPER case, so only the insert-time
      // fold makes it match this lower-case value.
      const WIDE_REF_DIGEST = `sha256:${'4'.repeat(63)}b`;
      const WIDE_GARBAGE_DIGEST = `sha256:${'4'.repeat(63)}c`;

      const WIDE_STATE_BODY = JSON.stringify({
        version: 8,
        stackName: 'WideStack',
        region: REGION,
        resources: {
          Container: {
            physicalId: 'wide-fn',
            resourceType: 'AWS::Lambda::Function',
            properties: {
              Code: {
                ImageUri: `${ACCOUNT}.DKR.ECR.${REGION.toUpperCase()}.AMAZONAWS.COM/${CONTAINER_REPO}:wide-tag`,
              },
            },
            attributes: {
              ResolvedImageUri: `${ACCOUNT}.DKR-ECR-FIPS.${REGION}.ON.AWS/${CONTAINER_REPO}@${WIDE_REF_DIGEST.toUpperCase()}`,
            },
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: Date.now(),
      });

      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === MARKER_KEY) return MARKER_BODY;
        if (key === WIDE_STATE_KEY) return WIDE_STATE_BODY;
        return null;
      });
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, WIDE_STATE_KEY];
        return [];
      });
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return { Contents: [], IsTruncated: false };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) {
          return {
            imageDetails: [
              {
                imageDigest: WIDE_TAG_DIGEST,
                imageTags: ['wide-tag'],
                imageSizeInBytes: 1,
                imagePushedAt: OLD,
              },
              { imageDigest: WIDE_REF_DIGEST, imageSizeInBytes: 1, imagePushedAt: OLD },
              {
                imageDigest: WIDE_GARBAGE_DIGEST,
                imageTags: ['wide-garbage'],
                imageSizeInBytes: 1,
                imagePushedAt: OLD,
              },
            ],
          };
        }
        return {};
      });

      await runGc(['--yes']);

      // Both live images survive; only the genuinely unreferenced one goes.
      // `toEqual` rather than `not.toContain` on purpose: a run that deleted
      // NOTHING would satisfy a pair of absence assertions, so the garbage
      // digest has to be present for the two survivals to mean anything.
      expect(deletedDigests()).toEqual([WIDE_GARBAGE_DIGEST]);
    });
  });

  // Issue #1847: the S3 asset-reference matchers were case-SENSITIVE while host
  // names are not, so `https://<bucket>.s3.<region>.AMAZONAWS.COM/<key>` in a
  // state file read as UNREFERENCED and gc DELETED the live object — the
  // irreversible direction.
  //
  // The fix is NOT the blanket `i` flag, and these arms are what say so. The
  // bucket name is folded ONLY where it is a DNS label (virtual-hosted) and
  // stays exact where it is a URI authority (`s3://`) or a path segment
  // (path-style); the KEY is never folded in any shape.
  describe('S3 host case-folding (issue #1847)', () => {
    const REGION_UPPER = REGION.toUpperCase();
    // Bucket-name case variants, DERIVED from the real name so they cannot
    // drift out of being variants of it.
    const BUCKET_UPPER = ASSET_BUCKET.toUpperCase();
    const BUCKET_MIXED = ASSET_BUCKET.replace(/^./, (c) => c.toUpperCase());

    it('derives bucket-name variants that really are variants', () => {
      // `BUCKET_MIXED` degenerates to `ASSET_BUCKET` if the bucket name ever
      // starts with a digit or a hyphen (both legal), which would silently turn
      // every mixed-case bucket arm below into a re-run of the canonical one.
      expect(BUCKET_UPPER).not.toBe(ASSET_BUCKET);
      expect(BUCKET_MIXED).not.toBe(ASSET_BUCKET);
      expect(BUCKET_MIXED).not.toBe(BUCKET_UPPER);
      expect(BUCKET_UPPER.toLowerCase()).toBe(ASSET_BUCKET);
      expect(BUCKET_MIXED.toLowerCase()).toBe(ASSET_BUCKET);
    });

    // Keys are deliberately NOT `<sha256>.<ext>`-shaped: the name-independent
    // CONTENT_HASH_KEY_RE pass collects those out of ANY string regardless of
    // host, which is exactly how #1781 measured 71 of 72 objects accidentally
    // protected with the host matchers fully broken. A content-hash-shaped key
    // here would make every arm below pass without the matchers doing anything.
    it('collects an UPPER-cased and a mixed-case HOST for all three S3 shapes', () => {
      // Virtual-hosted.
      expect([
        ...collect(`https://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM/upper-virtual.bin`)
          .s3Keys,
      ]).toEqual(['upper-virtual.bin']);
      expect([
        ...collect(`https://${ASSET_BUCKET}.S3.us-EAST-1.AmAzOnAwS.CoM/mixed-virtual.bin`).s3Keys,
      ]).toEqual(['mixed-virtual.bin']);

      // Path style.
      expect([
        ...collect(`https://S3.${REGION_UPPER}.AMAZONAWS.COM/${ASSET_BUCKET}/upper-path.bin`)
          .s3Keys,
      ]).toEqual(['upper-path.bin']);
      expect([
        ...collect(`https://s3.${REGION}.AmAzOnAwS.CoM/${ASSET_BUCKET}/mixed-path.bin`).s3Keys,
      ]).toEqual(['mixed-path.bin']);

      // `s3://` URI. The only case-carrying segment is the SCHEME (the bucket
      // is the authority — see the bucket-role arms below), and a scheme is
      // case-insensitive by RFC 3986 §3.1.
      expect([...collect(`S3://${ASSET_BUCKET}/upper-scheme-uri.bin`).s3Keys]).toEqual([
        'upper-scheme-uri.bin',
      ]);

      // The `https` scheme, for the same RFC reason — asserted on BOTH HTTPS
      // shapes, since they spell the scheme through the same constant and a
      // divergence between them would otherwise go unnoticed.
      expect([
        ...collect(`HTTPS://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM/upper-scheme.bin`)
          .s3Keys,
      ]).toEqual(['upper-scheme.bin']);
      expect([
        ...collect(`HTTPS://S3.${REGION_UPPER}.AMAZONAWS.COM/${ASSET_BUCKET}/upper-scheme-path.bin`)
          .s3Keys,
      ]).toEqual(['upper-scheme-path.bin']);

      // Lower-case counter-cases: byte-identical inputs still collect (the
      // #1758 convention — a fold that BROKE the canonical spelling would
      // otherwise pass every arm above).
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com/lower-virtual.bin`).s3Keys,
      ]).toEqual(['lower-virtual.bin']);
      expect([
        ...collect(`https://s3.${REGION}.amazonaws.com/${ASSET_BUCKET}/lower-path.bin`).s3Keys,
      ]).toEqual(['lower-path.bin']);
      expect([...collect(`s3://${ASSET_BUCKET}/lower-uri.bin`).s3Keys]).toEqual(['lower-uri.bin']);
    });

    it('folds EVERY partition suffix, not just the commercial one', () => {
      // Driven off the exported table for the #1785 reason: a partition arm
      // added there must arrive here on its own, or an upper-cased host in that
      // partition silently goes back to reading as unreferenced. The count floor
      // proves the loop saw its input.
      expect(PARTITION_TABLE.length).toBeGreaterThanOrEqual(7);
      for (const { urlSuffix } of PARTITION_TABLE) {
        const shouted = urlSuffix.toUpperCase();
        expect(
          [...collect(`https://${ASSET_BUCKET}.S3.${REGION_UPPER}.${shouted}/live.bin`).s3Keys],
          `virtual-hosted ${shouted}`
        ).toEqual(['live.bin']);
        expect(
          [...collect(`https://S3.${REGION_UPPER}.${shouted}/${ASSET_BUCKET}/live-path.bin`).s3Keys],
          `path-style ${shouted}`
        ).toEqual(['live-path.bin']);
      }
    });

    it('collects a case-variant BUCKET in the virtual-hosted shape — it is a DNS label', () => {
      // The bucket is the leftmost label of the HOST here, and host names are
      // case-insensitive, so every string below reaches the SAME live object.
      // Reading them as unreferenced is the irreversible delete this issue
      // closes, so the label is FOLDED for this shape alone.
      expect([
        ...collect(`https://${BUCKET_UPPER}.s3.${REGION}.amazonaws.com/upper-bucket.bin`).s3Keys,
      ]).toEqual(['upper-bucket.bin']);
      expect([
        ...collect(`https://${BUCKET_MIXED}.s3.${REGION}.amazonaws.com/mixed-bucket.bin`).s3Keys,
      ]).toEqual(['mixed-bucket.bin']);
      // Bucket AND host both shouted — the spelling a wholly upper-cased URL
      // in an imported record carries.
      expect([
        ...collect(`HTTPS://${BUCKET_UPPER}.S3.${REGION_UPPER}.AMAZONAWS.COM/all-upper.bin`).s3Keys,
      ]).toEqual(['all-upper.bin']);

      // The widening is still ANCHORED: a case-variant label only counts inside
      // the full virtual-hosted shape, so it cannot be used to pin an object
      // from arbitrary text (the `AWS_URL_SUFFIXES` "no-op gc" hazard).
      expect([...collect(`see also ${BUCKET_UPPER}/not-a-url.bin`).s3Keys]).toEqual([]);
      expect([
        ...collect(`https://${BUCKET_UPPER}.s3.${REGION}.example.com/lookalike.bin`).s3Keys,
      ]).toEqual([]);
    });

    it('does NOT collect a case-variant BUCKET where it is not a DNS label', () => {
      // THE arm that separates this fix from the blanket `i` flag. In these two
      // shapes the bucket is a URI AUTHORITY (`s3://`, sent verbatim by the
      // SDK) and a PATH segment (path-style, compared byte-for-byte by S3), so
      // an upper-cased spelling addresses a bucket that cannot exist — S3
      // rejects upper case in bucket names. Collecting it would protect an
      // object nothing references. Asserted as the shape the blanket flag
      // emits: with `i` on these two regexes, every string below collects.
      const notDnsLabel = [
        `s3://${BUCKET_UPPER}/bucketcase-uri.bin`,
        `s3://${BUCKET_MIXED}/bucketcase-uri-mixed.bin`,
        `S3://${BUCKET_UPPER}/bucketcase-uri-upper-scheme.bin`,
        `https://s3.${REGION}.amazonaws.com/${BUCKET_UPPER}/bucketcase-path.bin`,
        `https://s3.${REGION}.amazonaws.com/${BUCKET_MIXED}/bucketcase-path-mixed.bin`,
        `https://S3.${REGION_UPPER}.AMAZONAWS.COM/${BUCKET_UPPER}/bucketcase-path-upper.bin`,
      ];
      for (const value of notDnsLabel) {
        expect([...collect(value).s3Keys], value).toEqual([]);
      }
    });

    it('keeps refusing a look-alike host when the host is UPPER-cased', () => {
      // The suffix set stays CLOSED under folding: `[eE][xX]...` is not one of
      // its arms, and the ECR-only `on.aws` still does not reach the S3 shapes.
      const lookAlikes = [
        `https://${ASSET_BUCKET}.S3.${REGION_UPPER}.EXAMPLE.COM/lookalike.bin`,
        `https://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM.EVIL.COM/lookalike.bin`,
        `https://S3.${REGION_UPPER}.EXAMPLE.COM/${ASSET_BUCKET}/lookalike.bin`,
        `https://${ASSET_BUCKET}.S3.${REGION_UPPER}.ON.AWS/leak.bin`,
        `https://S3.${REGION_UPPER}.ON.AWS/${ASSET_BUCKET}/leak.bin`,
      ];
      for (const value of lookAlikes) {
        expect([...collect(value).s3Keys], value).toEqual([]);
      }
    });

    it('collects the KEY verbatim — S3 keys are case-sensitive', () => {
      // The mirror of the ECR tag arm. Widening the HOST is safe; carrying the
      // fold onto the collected KEY is not — the ECR digest is lower-cased on
      // insert precisely because it must match a lower-case value, and copying
      // that move here (`s3Keys.add(match[1].toLowerCase())`, the regression
      // this arm is written against) would collect a spelling that can never
      // equal the `ListObjectsV2` key: collected yet INERT, with the live
      // object deleted anyway. Asserted through all THREE shapes, since one
      // insert site feeds them and a per-shape copy could diverge.
      expect([
        ...collect(`https://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM/Mixed-Key.BIN`).s3Keys,
      ]).toEqual(['Mixed-Key.BIN']);
      expect([
        ...collect(`https://S3.${REGION_UPPER}.AMAZONAWS.COM/${ASSET_BUCKET}/Mixed-Path.BIN`)
          .s3Keys,
      ]).toEqual(['Mixed-Path.BIN']);
      expect([...collect(`S3://${ASSET_BUCKET}/Mixed-Uri.BIN`).s3Keys]).toEqual(['Mixed-Uri.BIN']);
    });

    it('folds with two-character classes, which U+212A cannot slip through', () => {
      // The measurement `caseFoldLiteral`'s doc rests on, and the whole reason
      // the fold is spelled as classes rather than as the `i` flag. The
      // matchers carry no `u` flag today, so this pins what adding one later
      // could silently widen: with classes, nothing.
      // Spelled as an escape, never as the literal glyph: U+212A is visually
      // indistinguishable from ASCII `K` in a diff, and this arm is about the
      // difference between them.
      const KELVIN = '\u212A';
      expect(/k/iu.test(KELVIN)).toBe(true);
      expect(/[kK]/u.test(KELVIN)).toBe(false);

      // Both folded segments that actually contain a `k`: the `cloud.adc-e.uk`
      // suffix, and the bucket LABEL now folded for the virtual-hosted shape.
      expect(ASSET_BUCKET).toContain('k');
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.${REGION}.cloud.adc-e.u${KELVIN}/kelvin-suffix.bin`)
          .s3Keys,
      ]).toEqual([]);
      expect([
        ...collect(
          `https://${ASSET_BUCKET.replace('k', KELVIN)}.s3.${REGION}.amazonaws.com/kelvin-bucket.bin`
        ).s3Keys,
      ]).toEqual([]);

      // ASCII counter-cases: the same two strings with a real `k` DO collect,
      // so neither absence above can come from the shape being wrong.
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.${REGION}.cloud.adc-e.uk/kelvin-suffix.bin`).s3Keys,
      ]).toEqual(['kelvin-suffix.bin']);
      expect([
        ...collect(`https://${ASSET_BUCKET}.s3.${REGION}.amazonaws.com/kelvin-bucket.bin`).s3Keys,
      ]).toEqual(['kelvin-bucket.bin']);
    });

    it('keeps live objects referenced by a case-varied host and deletes the non-DNS bucket variants', async () => {
      // The end-to-end twin of the collect()-level arms, in the shape of the
      // cn-north-1 / UPPER-host ECR tests: what the fix has to guarantee is
      // that `cdkd gc` does NOT delete these objects, which a collection
      // assertion cannot say on its own.
      //
      // The two non-DNS bucket variants are the discriminators in BOTH
      // directions: they must be DELETED, so the run cannot pass by gc doing
      // nothing, and a blanket `i` flag would keep them alive and red this.
      const CASE_STATE_KEY = `cdkd/CaseStack/${REGION}/state.json`;
      const CASE_STATE_BODY = JSON.stringify({
        version: 8,
        stackName: 'CaseStack',
        region: REGION,
        resources: {
          Fn: {
            physicalId: 'case-fn',
            resourceType: 'AWS::Lambda::Function',
            properties: {
              Environment: {
                Variables: {
                  UPPER_VIRTUAL: `https://${ASSET_BUCKET}.S3.${REGION_UPPER}.AMAZONAWS.COM/case-virtual.bin`,
                  MIXED_PATH: `https://s3.${REGION}.AmAzOnAwS.CoM/${ASSET_BUCKET}/case-path.bin`,
                  UPPER_URI: `S3://${ASSET_BUCKET}/case-uri.bin`,
                  // Bucket as a DNS LABEL — names the live object, must survive.
                  VIRTUAL_BUCKET_CASE: `https://${BUCKET_UPPER}.s3.${REGION}.amazonaws.com/case-virtual-bucket.bin`,
                  // Bucket as a PATH segment / URI authority — addresses a
                  // bucket that cannot exist, so these two protect nothing.
                  PATH_BUCKET_CASE: `https://s3.${REGION}.amazonaws.com/${BUCKET_UPPER}/case-path-bucket.bin`,
                  URI_BUCKET_CASE: `s3://${BUCKET_UPPER}/case-uri-bucket.bin`,
                },
              },
            },
            attributes: {},
            dependencies: [],
          },
        },
        outputs: {},
        lastModified: Date.now(),
      });

      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === MARKER_KEY) return MARKER_BODY;
        if (key === CASE_STATE_KEY) return CASE_STATE_BODY;
        return null;
      });
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [MARKER_KEY, CASE_STATE_KEY];
        return [];
      });
      mockS3Send.mockImplementation(async (command: object) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [
              { Key: 'case-virtual.bin', Size: 100, LastModified: OLD },
              { Key: 'case-path.bin', Size: 100, LastModified: OLD },
              { Key: 'case-uri.bin', Size: 100, LastModified: OLD },
              { Key: 'case-virtual-bucket.bin', Size: 100, LastModified: OLD },
              { Key: 'case-path-bucket.bin', Size: 100, LastModified: OLD },
              { Key: 'case-uri-bucket.bin', Size: 100, LastModified: OLD },
            ],
            IsTruncated: false,
          };
        }
        return {};
      });
      mockEcrSend.mockImplementation(async (command: object) => {
        if (command instanceof DescribeImagesCommand) return { imageDetails: [] };
        return {};
      });

      await runGc(['--yes']);

      // `toEqual` rather than a set of absence assertions on purpose: a run
      // that deleted NOTHING would satisfy those, so the two non-DNS variants
      // have to be present for the four survivals to mean anything.
      expect(deletedS3Keys()).toEqual(['case-path-bucket.bin', 'case-uri-bucket.bin']);
    });
  });

  // Issue #1995: `--region` was used VERBATIM for both the AWS clients and the
  // bootstrap marker KEY. An upper-cased region therefore built clients whose
  // endpoint resolution is case-sensitive, and looked for
  // `cdkd-bootstrap/US-EAST-1.json` — missing the marker `cdkd bootstrap`
  // wrote and reporting a region that HAS assets as not opted in. The failure
  // direction is the safe one (gc deletes nothing), so these arms are about the
  // command working at all.
  describe('--region case (issue #1995)', () => {
    const REGION_UPPER = REGION.toUpperCase();
    const RAW_MARKER_KEY = `cdkd-bootstrap/${REGION_UPPER}.json`;

    /** Every bootstrap-marker key gc probed, in order. */
    function markerProbes(): string[] {
      return stateBackendMocks.getRawObject.mock.calls
        .map((c) => c[0] as string)
        .filter((key) => key.startsWith('cdkd-bootstrap/'));
    }

    it('uses fixture spellings that actually differ', () => {
      // Guards the fixture itself: every arm below runs with an upper-cased
      // region, and if the two spellings were equal they would prove nothing.
      expect(REGION_UPPER).not.toBe(REGION);
      expect(RAW_MARKER_KEY).not.toBe(MARKER_KEY);
    });

    it('canonicalizes the region before building EVERY AWS client', async () => {
      await runGcInRegion(REGION_UPPER, ['--yes']);

      // SDK endpoint resolution is case-sensitive, so `US-EAST-1` reaching any
      // of these resolves the wrong partition. Asserted per client rather than
      // once: they are three separate constructions from the same variable, and
      // a future edit can canonicalize one and miss the others.
      const ecrRegions = vi.mocked(ECRClient).mock.calls.map((c) => c[0]?.region);
      expect(ecrRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of ecrRegions) expect(r).toBe(REGION);

      const awsClientRegions = vi.mocked(AwsClients).mock.calls.map((c) => c[0]?.region);
      expect(awsClientRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of awsClientRegions) expect(r).toBe(REGION);

      // The role-arn assumption happens BEFORE any client is built and takes
      // its own region argument, so it is a separate call site with no test
      // until now — and an STS client for the wrong partition fails the assume
      // outright.
      expect(vi.mocked(applyRoleArnIfSet)).toHaveBeenCalledWith(
        expect.objectContaining({ region: REGION })
      );
      // The marker-read client and the state backend, the two the test name
      // was over-claiming until now. Both are separate constructions from the
      // same variable, which is exactly how one gets missed.
      const s3ClientRegions = vi.mocked(S3Client).mock.calls.map((c) => c[0]?.region);
      expect(s3ClientRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of s3ClientRegions) expect(r).toBe(REGION);

      const backendRegions = vi.mocked(S3StateBackend).mock.calls.map((c) => c[2]?.region);
      expect(backendRegions.length).toBeGreaterThanOrEqual(1);
      for (const r of backendRegions) expect(r).toBe(REGION);
    });

    it('finds the CANONICAL marker from an UPPER-cased --region', async () => {
      await runGcInRegion(REGION_UPPER, ['--yes']);

      // Proceeded all the way to the deletion phase instead of taking the
      // not-opted-in no-op — the same outcome the canonical-region run has.
      expect(deletedS3Keys()).toEqual(['garbage-old.zip']);
      expect(markerProbes()[0]).toBe(MARKER_KEY);
    });

    it('still finds a marker written under the RAW upper-cased region', async () => {
      // The pre-#1820 population: `AWS_REGION=US-EAST-1 cdkd bootstrap` wrote
      // the marker under the un-folded spelling. Folding the read and stopping
      // would LOSE a marker the pre-fold read found.
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) => {
        if (key === RAW_MARKER_KEY) return MARKER_BODY;
        if (key === STATE_KEY) return STATE_BODY;
        if (key === PREFIXED_STATE_KEY) return PREFIXED_STATE_BODY;
        return null;
      });
      stateBackendMocks.listRawKeys.mockImplementation(async (prefix: string) => {
        if (prefix === '') return [RAW_MARKER_KEY, STATE_KEY, PREFIXED_STATE_KEY];
        return [];
      });

      await runGcInRegion(REGION_UPPER, ['--yes']);

      expect(deletedS3Keys()).toEqual(['garbage-old.zip']);
      // Canonical FIRST, raw second — the order matters: the canonical key is
      // what the write side should converge on, so it must win when both exist.
      expect(markerProbes()).toEqual([MARKER_KEY, RAW_MARKER_KEY]);
    });

    it('does not probe a second key when the region is already canonical', async () => {
      // The common path must still cost exactly one read.
      stateBackendMocks.getRawObject.mockResolvedValue(null);

      await runGc([]);

      expect(markerProbes()).toEqual([MARKER_KEY]);
      expectNothingDeleted();

      // ...and the not-opted-in message names the ONE key it looked at, with no
      // stray separator from the two-key branch.
      const notOptedIn = loggerMocks.info.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('No bootstrap marker for region'));
      expect(notOptedIn).toContain(`(${MARKER_KEY})`);
    });

    it('names BOTH probed keys when neither holds a marker', async () => {
      // The user's next move is to look for the marker themselves, so the
      // message has to say which keys were actually read — with an upper-cased
      // region that is two, not one.
      stateBackendMocks.getRawObject.mockResolvedValue(null);

      await runGcInRegion(REGION_UPPER, []);

      expect(markerProbes()).toEqual([MARKER_KEY, RAW_MARKER_KEY]);
      const notOptedIn = loggerMocks.info.mock.calls
        .map((c) => String(c[0]))
        .find((line) => line.includes('No bootstrap marker for region'));
      expect(notOptedIn).toContain(`(${MARKER_KEY}, ${RAW_MARKER_KEY})`);
      expectNothingDeleted();
    });

    it('refuses a marker naming an invalid bucket, deleting nothing (go-to-k/cdkd#4114)', async () => {
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === MARKER_KEY
          ? JSON.stringify({ ...JSON.parse(MARKER_BODY), assetBucket: 'Some Other Bucket' })
          : null
      );

      await expect(runGc(['--yes'])).rejects.toThrow(/is malformed/);
      expectNothingDeleted();
      expect(s3CommandNames()).not.toContain(ListObjectsV2Command.name);
    });

    it('blames the key the marker was actually READ from when it is corrupt', async () => {
      // `resolvedMarkerKey` exists only so this message is true. With a corrupt
      // marker at the RAW key, naming the canonical one would send the user to
      // a file that does not exist.
      stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
        key === RAW_MARKER_KEY ? '{ not json' : null
      );

      await expect(runGcInRegion(REGION_UPPER, ['--yes'])).rejects.toThrow(RAW_MARKER_KEY);
      expectNothingDeleted();
    });
  });
});
