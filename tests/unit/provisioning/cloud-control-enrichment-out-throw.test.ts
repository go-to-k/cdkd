import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const { mockCloudControlSend, mockLoggerDebug, mockLoggerWarn } = vi.hoisted(() => ({
  mockCloudControlSend: vi.fn(),
  mockLoggerDebug: vi.fn(),
  mockLoggerWarn: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

// Tests reject with a null-prototype object because `String()` throws on it.
const { mockGetAccountInfo } = vi.hoisted(() => ({ mockGetAccountInfo: vi.fn() }));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: mockGetAccountInfo,
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: mockLoggerDebug,
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return {
    getLogger: () => ({
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  CloudControlOperationFailedError,
  CloudControlProvider,
} from '../../../src/provisioning/cloud-control-provider.js';

const PROVIDER_FILE = join(process.cwd(), 'src/provisioning/cloud-control-provider.ts');

const FAMILY: readonly { readonly file: string; readonly source: string }[] = [
  PROVIDER_FILE,
  ...companionFiles(PROVIDER_FILE),
].map((file) => ({
  file: relative(process.cwd(), file).split(sep).join('/'),
  source: readFileSync(file, 'utf-8'),
}));

/** Keep the `\s*` flexibility: Prettier can wrap this ternary across lines. */
const BARE_STRINGIFY =
  /(\w+)\s+instanceof\s+Error\s*\?\s*\1\.message\s*:\s*String\(\s*\1\s*\)/g;

describe('cloud-control-provider bare String() out-throw (#3309)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudControlProvider();
  });

  it('degrades an enrichment whose failure cannot be stringified, instead of failing the create', async () => {
    // Reject `getAccountInfo`, not the SDK send: only that reaches the KMS ARN branch's catch.
    mockGetAccountInfo.mockRejectedValue(
      Object.assign(Object.create(null) as object, { code: 'ECONNRESET' })
    );
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({
          ProgressEvent: { RequestToken: 'tok', OperationStatus: 'SUCCESS', Identifier: 'key-1' },
        });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'key-1' },
        });
      }
      return Promise.resolve({});
    });

    const result = await provider.create('Key', 'AWS::KMS::Key', {});

    expect(result.physicalId).toBe('key-1');
    const logged = [...mockLoggerDebug.mock.calls, ...mockLoggerWarn.mock.calls]
      .flat()
      .map((c) => String(c))
      .join('\n');
    expect(logged).not.toContain('convert object to primitive');
  });

  it('warns about a remnant whose cleanup rejected with a value that cannot be stringified (go-to-k/cdkd#5254)', async () => {
    // `delete()` wraps every failure, so it is stubbed to reject with a raw value that `String()`
    // throws on.
    vi.spyOn(provider, 'delete').mockRejectedValue(
      Object.assign(Object.create(null) as object, { code: 'ECONNRESET' })
    );
    const createFailure = new CloudControlOperationFailedError(
      'stabilization failed',
      'AWS::Synthetics::Canary',
      'Canary',
      'cdkd-remnant',
      'GeneralServiceException',
      'CREATE'
    );
    const cleanup = (
      provider as unknown as {
        cleanupFailedCreateRemnant(
          error: unknown,
          resourceType: string,
          logicalId: string,
          mask: (s: string) => string
        ): Promise<void>;
      }
    ).cleanupFailedCreateRemnant(createFailure, 'AWS::Synthetics::Canary', 'Canary', (s) => s);

    await expect(cleanup).resolves.toBeUndefined();
    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain(
      'Failed to delete the remnant cdkd-remnant left by the failed CREATE of Canary ' +
        '(a retry may fail with AlreadyExists until it is removed manually): ' +
        'a value that could not be converted to text'
    );
  });

  it('reads the whole provider family, companion files included', () => {
    const files = FAMILY.map((f) => f.file);
    expect(files).toContain('src/provisioning/cloud-control-provider.ts');
    expect(files).toContain('src/provisioning/cloud-control/enrich.ts');
    expect(files).toContain('src/provisioning/cloud-control/create.ts');
    expect(files).toContain('src/provisioning/cloud-control/wait.ts');
  });

  it('leaves no live site', () => {
    const withContext = FAMILY.flatMap(({ file, source }) =>
      [...source.matchAll(BARE_STRINGIFY)].map((m) => {
        const before = source.slice(0, m.index ?? 0);
        const line = before.split('\n').length;
        const lineText = source.split('\n')[line - 1] ?? '';
        const trimmed = lineText.trim();
        const isComment = trimmed.startsWith('//') || trimmed.startsWith('*');
        return { file, line, isComment };
      })
    );

    const live = withContext.filter((m) => !m.isComment);
    expect(live).toEqual([]);

    for (const banned of [
      'error instanceof Error ? error.message : String(error)',
      'error instanceof Error\n      ? error.message\n      : String(error)',
    ]) {
      expect(banned.match(BARE_STRINGIFY), banned).toHaveLength(1);
    }
    const sourceOf = (file: string): string =>
      FAMILY.find((f) => f.file === file)?.source ?? '';
    expect(sourceOf('src/provisioning/cloud-control/enrich.ts')).toContain(
      'describeAwsFailure(error).detail'
    );
    expect(sourceOf('src/provisioning/cloud-control/create.ts')).toContain(
      'describeAwsFailure(cleanupError).detail'
    );
  });
});
