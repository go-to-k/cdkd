/**
 * go-to-k/cdkd#8094: a Cloud Control FAILED progress event with an
 * `ErrorCode` and no `StatusMessage` printed `<OP> failed for <id>: Unknown
 * error`. Measured (us-east-1, 2026-12-12): an `AWS::MemoryDB::User` update
 * returned `ErrorCode: InternalFailure, StatusMessage: null`, and the user
 * could not tell a handler crash from a validation refusal.
 *
 * Each operation is driven through a FAILED event with no message, and a
 * source fence keeps every read of a progress event's `StatusMessage` inside
 * the one formatter.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const mockCloudControlSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn() },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import {
  CloudControlProvider,
  CloudControlOperationFailedError,
} from '../../../src/provisioning/cloud-control-provider.js';

const TYPE = 'AWS::MemoryDB::User';

/** Every `GetResourceRequestStatus` answers this FAILED event. */
function failWith(event: Record<string, unknown>): void {
  mockCloudControlSend.mockImplementation((command: { constructor: { name: string } }) => {
    const name = command.constructor.name;
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({
        ProgressEvent: { OperationStatus: 'FAILED', TypeName: TYPE, ...event },
      });
    }
    // Create / Update / Delete hand back a token; anything else (the
    // remnant cleanup's reads) answers empty.
    return Promise.resolve({ ProgressEvent: { RequestToken: `tok-${name}` } });
  });
}

describe('a FAILED Cloud Control event with no StatusMessage (go-to-k/cdkd#8094)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      Promise.resolve();
  });

  it.each(['CREATE', 'UPDATE', 'DELETE'] as const)(
    '%s names the ErrorCode instead of "Unknown error"',
    async (operation) => {
      failWith({ ErrorCode: 'InternalFailure' });
      const error = await provider.waitForOperation('tok', 'RMDTags', operation, TYPE).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(CloudControlOperationFailedError);
      expect((error as Error).message).toBe(
        `${operation} failed for RMDTags: ErrorCode:InternalFailure (the Cloud Control handler returned no message).`
      );
      expect((error as CloudControlOperationFailedError).ccErrorCode).toBe('InternalFailure');
    }
  );

  it('create() carries it end to end', async () => {
    failWith({ ErrorCode: 'InternalFailure' });
    const error = await provider.create('RMDTags', TYPE, { UserName: 'u' }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(String((error as Error).message)).toContain(
      'ErrorCode:InternalFailure (the Cloud Control handler returned no message).'
    );
    expect(String((error as Error).message)).not.toContain('Unknown error');
  });

  it('a StatusMessage still wins over the code', async () => {
    failWith({ ErrorCode: 'InvalidRequest', StatusMessage: 'Property validation failure' });
    const error = await provider.waitForOperation('tok', 'R', 'UPDATE', TYPE).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((error as Error).message).toBe('UPDATE failed for R: Property validation failure');
  });

  it('no code either says so, never "Unknown error"', async () => {
    failWith({});
    const error = await provider.waitForOperation('tok', 'R', 'DELETE', TYPE).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((error as Error).message).toBe(
      'DELETE failed for R: the Cloud Control handler returned no message and no error code'
    );
  });
});

describe('source fence: one reader of a progress event StatusMessage (go-to-k/cdkd#8094)', () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return walk(path);
      return path.endsWith('.ts') && !path.endsWith('.generated.ts') ? [path] : [];
    });
  }
  const files = walk(join(__dirname, '../../../src'));

  it('reads `.StatusMessage` only in progressEventFailureText', () => {
    const readers = files.filter((f) => /\.StatusMessage\b/.test(readFileSync(f, 'utf8')));
    // A destructuring read too, flat or nested
    // (`const { ProgressEvent: { StatusMessage } } = r`): any bare
    // `StatusMessage` key outside the generated schema tables.
    const destructured = files.filter((f) =>
      /[{,]\s*StatusMessage\s*[,}:]/.test(readFileSync(f, 'utf8'))
    );
    expect(destructured).toEqual([]);
    expect(readers.map((f) => f.slice(f.indexOf('src/')))).toEqual([
      'src/provisioning/cloud-control/wait.ts',
    ]);
    const wait = readFileSync(readers[0]!, 'utf8');
    expect(wait.match(/\.StatusMessage\b/g)).toHaveLength(1);
    const fn = wait.slice(wait.indexOf('export function progressEventFailureText'));
    expect(fn.slice(0, fn.indexOf('\n}\n'))).toMatch(/\.StatusMessage\b/);
  });

  it('polls `GetResourceRequestStatus` only in wait.ts', () => {
    // A new poller would read FAILED events outside the formatter.
    const pollers = files.filter((f) =>
      /new GetResourceRequestStatusCommand\(/.test(readFileSync(f, 'utf8'))
    );
    expect(pollers.map((f) => f.slice(f.indexOf('src/')))).toEqual([
      'src/provisioning/cloud-control/wait.ts',
    ]);
  });

  it("wait.ts has no 'Unknown error' fallback left", () => {
    expect(
      readFileSync(join(__dirname, '../../../src/provisioning/cloud-control/wait.ts'), 'utf8')
    ).not.toMatch(/['"]Unknown error['"]/);
  });
});
