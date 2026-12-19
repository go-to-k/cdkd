/**
 * go-to-k/cdkd#8651 -- every route that schedules a template KMS key's
 * deletion applies the same window, and an undeclared `PendingWindowInDays`
 * means CloudFormation's 30 days (the `AWS::KMS::Key` default; measured on a
 * CloudFormation stack delete). `KMSProvider.delete` used to send 7.
 *
 * Generated twice over the class:
 * - every `ScheduleKeyDeletionCommand` built under `src/` reads its window
 *   through `kms-pending-window.ts`, or is named below with why it is not a
 *   template key's deletion;
 * - each entry point a key deletion takes -- `KMSProvider.delete` (the SDK
 *   route, which rollback, replacement and destroy deletes of an sdk record
 *   all reach) and the Cloud Control delete of `AWS::KMS::Key` and
 *   `AWS::KMS::ReplicaKey` records -- is driven over the same generated
 *   `PendingWindowInDays` inputs, and each must schedule the same window. A
 *   Cloud Control record without a usable window keeps `DeleteResource`,
 *   whose handler sends none, so KMS applies its 30-day default.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockKmsSend = vi.fn();
const mockCloudControlSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: class {
      send = mockKmsSend;
      config = { region: () => Promise.resolve('us-east-1') };
      destroy = vi.fn();
    },
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { DescribeKeyCommand, ScheduleKeyDeletionCommand } from '@aws-sdk/client-kms';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  KMS_DEFAULT_PENDING_WINDOW_DAYS,
  kmsPendingWindowDays,
} from '../../../src/provisioning/kms-pending-window.js';

const SRC = join(__dirname, '../../../src');

/** Files building a `ScheduleKeyDeletionCommand` that is not a template key's deletion. */
const NOT_A_TEMPLATE_KEY: ReadonlyMap<string, string> = new Map([
  [
    'deployment/noecho-mac-key.ts',
    "retires cdkd's own NoEcho MAC key it just created and never used; no template declares it",
  ],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

/** Every `PendingWindowInDays` shape a record can hold. */
const WINDOW_INPUTS: readonly unknown[] = [
  undefined,
  null,
  ...Array.from({ length: 36 }, (_, n) => n),
  ...Array.from({ length: 36 }, (_, n) => String(n)),
  ' 7 ',
  '',
  'x',
  7.5,
  true,
  {},
];

const recordOf = (value: unknown): Record<string, unknown> =>
  value === undefined ? {} : { PendingWindowInDays: value };

describe('every KMS key deletion window goes through kms-pending-window.ts (#8651)', () => {
  it('the default is CloudFormation’s 30 days', () => {
    expect(KMS_DEFAULT_PENDING_WINDOW_DAYS).toBe(30);
    expect(kmsPendingWindowDays(undefined)).toBe(30);
    expect(kmsPendingWindowDays({})).toBe(30);
  });

  it('every ScheduleKeyDeletionCommand under src/ reads the shared window', () => {
    const sites = sourceFiles(SRC).filter((file) =>
      readFileSync(file, 'utf8').includes('new ScheduleKeyDeletionCommand(')
    );
    // A floor: the SDK route, the Cloud Control forward and the NoEcho key.
    expect(sites.length).toBeGreaterThanOrEqual(3);
    for (const file of sites) {
      const rel = relative(SRC, file).split('\\').join('/');
      if (NOT_A_TEMPLATE_KEY.has(rel)) continue;
      expect(
        readFileSync(file, 'utf8'),
        `${rel} schedules a KMS key deletion without kms-pending-window.ts: an undeclared ` +
          `window must be CloudFormation's ${KMS_DEFAULT_PENDING_WINDOW_DAYS} days on every route`
      ).toMatch(/from '[./]*kms-pending-window\.js'/);
    }
    for (const rel of NOT_A_TEMPLATE_KEY.keys()) {
      expect(sites.map((f) => relative(SRC, f).split('\\').join('/'))).toContain(rel);
    }
  });
});

describe('each key-deletion entry point schedules the same window (#8651)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockKmsSend.mockImplementation((cmd: unknown) =>
      Promise.resolve(
        cmd instanceof DescribeKeyCommand ? { KeyMetadata: { KeyState: 'PendingDeletion' } } : {}
      )
    );
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
  });

  /** The window the SDK route sends for a record. */
  async function sdkWindow(record: Record<string, unknown>): Promise<unknown> {
    mockKmsSend.mockClear();
    await new KMSProvider().delete('Key', 'key-1', 'AWS::KMS::Key', record, {
      expectedRegion: 'us-east-1',
    });
    const sent = mockKmsSend.mock.calls.filter((c) => c[0] instanceof ScheduleKeyDeletionCommand);
    expect(sent).toHaveLength(1);
    return (sent[0]![0] as ScheduleKeyDeletionCommand).input.PendingWindowInDays;
  }

  /**
   * The window the Cloud Control route schedules for a record: the one its
   * direct `ScheduleKeyDeletion` sends, else KMS's own default after a
   * `DeleteResource` (the handler sends no window).
   */
  async function ccWindow(type: string, record: Record<string, unknown>): Promise<unknown> {
    mockKmsSend.mockClear();
    mockCloudControlSend.mockClear();
    const provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
      Promise.resolve();
    await provider.delete('Key', 'key-1', type, record, { expectedRegion: 'us-east-1' });
    const direct = mockKmsSend.mock.calls.filter((c) => c[0] instanceof ScheduleKeyDeletionCommand);
    const viaCc = mockCloudControlSend.mock.calls.filter(
      (c) => c[0]?.constructor?.name === 'DeleteResourceCommand'
    );
    expect(direct.length + viaCc.length).toBe(1);
    return direct.length === 1
      ? (direct[0]![0] as ScheduleKeyDeletionCommand).input.PendingWindowInDays
      : KMS_DEFAULT_PENDING_WINDOW_DAYS;
  }

  it.each(WINDOW_INPUTS.map((value) => [JSON.stringify(value) ?? 'undefined', value] as const))(
    'PendingWindowInDays %s: the SDK and both Cloud Control key types agree',
    async (_label, value) => {
      const record = recordOf(value);
      const expected = kmsPendingWindowDays(record);
      expect(expected).toBeGreaterThanOrEqual(7);
      expect(expected).toBeLessThanOrEqual(30);
      expect(await sdkWindow(record)).toBe(expected);
      expect(await ccWindow('AWS::KMS::Key', record)).toBe(expected);
      expect(await ccWindow('AWS::KMS::ReplicaKey', record)).toBe(expected);
    }
  );

  it('an undeclared window is 30 days on the SDK route, never 7', async () => {
    expect(await sdkWindow({})).toBe(30);
    expect(await sdkWindow({ Description: 'd' })).toBe(30);
  });

  it('a declared window is sent as declared on every route', async () => {
    for (const declared of [7, '7', 14, 30, '30']) {
      const n = Number(declared);
      expect(await sdkWindow({ PendingWindowInDays: declared })).toBe(n);
      expect(await ccWindow('AWS::KMS::Key', { PendingWindowInDays: declared })).toBe(n);
      expect(await ccWindow('AWS::KMS::ReplicaKey', { PendingWindowInDays: declared })).toBe(n);
    }
  });
});
