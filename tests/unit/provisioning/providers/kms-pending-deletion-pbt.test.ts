/**
 * Property test of the real `KMSProvider` read and delete over random event
 * sequences, the twin of the TLA+ model
 * `specs/tla/kms-pending-deletion/CdkdKmsPendingDeletion.tla` (go-to-k/cdkd#8786):
 *
 *   NoSilentPending -> a drift read that reports the key clean was taken from
 *     a live key, never from one KMS has scheduled for deletion, also after
 *     `--accept` recorded what an earlier read showed.
 *   NoStuckDestroy -> a destroy never fails on a key that is pending deletion
 *     or gone: no run is left that cannot remove the record.
 *
 * The fake KMS behaves as measured on #8786: a pending key describes as
 * `PendingDeletion` / `Enabled: false`, a second `ScheduleKeyDeletion` is
 * `KMSInvalidStateException`, a deleted key is `NotFoundException`.
 *
 * Replay a failure with the `{ seed, path, endOnFailure: true }` fast-check
 * prints, pasted into the `fc.assert` parameters below.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import fc from 'fast-check';

const mockSend = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const quiet = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => quiet(),
  });
  return { getLogger: () => quiet() };
});

import { KMSProvider } from '../../../../src/provisioning/providers/kms-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../../src/types/resource.js';
import {
  DescribeKeyCommand,
  GetKeyPolicyCommand,
  GetKeyRotationStatusCommand,
  KMSInvalidStateException,
  ListResourceTagsCommand,
  NotFoundException,
  ScheduleKeyDeletionCommand,
} from '@aws-sdk/client-kms';

type Aws = 'live' | 'pending' | 'gone';
type Event = 'oobSchedule' | 'expire' | 'drift' | 'accept' | 'destroy' | 'interrupt';

const KEY_ID = '11111111-2222-3333-4444-555555555555';

function fakeKms(world: { aws: Aws }): void {
  mockSend.mockImplementation((command: unknown) => {
    if (world.aws === 'gone') {
      return Promise.reject(new NotFoundException({ message: 'gone', $metadata: {} }));
    }
    if (command instanceof DescribeKeyCommand) {
      const pending = world.aws === 'pending';
      return Promise.resolve({
        KeyMetadata: {
          KeyId: KEY_ID,
          KeyState: pending ? 'PendingDeletion' : 'Enabled',
          Enabled: !pending,
          KeySpec: 'SYMMETRIC_DEFAULT',
          ...(pending && { DeletionDate: new Date('2027-01-01T00:00:00Z') }),
        },
      });
    }
    if (command instanceof GetKeyPolicyCommand) {
      return Promise.resolve({ Policy: '{"Statement":[]}' });
    }
    if (command instanceof GetKeyRotationStatusCommand) {
      return Promise.resolve({ KeyRotationEnabled: false });
    }
    if (command instanceof ListResourceTagsCommand) return Promise.resolve({ Tags: [] });
    if (command instanceof ScheduleKeyDeletionCommand) {
      if (world.aws === 'pending') {
        return Promise.reject(
          new KMSInvalidStateException({ message: 'pending deletion', $metadata: {} })
        );
      }
      world.aws = 'pending';
      return Promise.resolve({});
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
}

async function drift(
  provider: KMSProvider,
  recordedEnabled: boolean
): Promise<{ report: 'clean' | 'drifted' | 'deleted'; liveEnabled?: boolean }> {
  const read = await provider.readCurrentState(KEY_ID, 'MyKey', 'AWS::KMS::Key', {});
  if (read === RESOURCE_NOT_FOUND) return { report: 'deleted' };
  const liveEnabled = (read as Record<string, unknown>)['Enabled'] === true;
  return { report: liveEnabled === recordedEnabled ? 'clean' : 'drifted', liveEnabled };
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer, got '${raw}'`);
  return value;
}
const SEED = intFromEnv('CDKD_PBT_SEED', 8786);
const RUNS = intFromEnv('CDKD_PBT_RUNS', 1000);

describe('KMS pending deletion properties (go-to-k/cdkd#8786)', () => {
  it('NoSilentPending and NoStuckDestroy hold over every event sequence', async () => {
    const reach = { driftAfterPendingAccept: 0, destroyNotLive: 0 };
    const event = fc.constantFrom<Event>(
      'oobSchedule',
      'expire',
      'drift',
      'accept',
      'destroy',
      'interrupt'
    );
    await fc.assert(
      fc.asyncProperty(fc.array(event, { maxLength: 8 }), async (events) => {
        mockSend.mockReset();
        const provider = new KMSProvider();
        const world = { aws: 'live' as Aws };
        fakeKms(world);
        let record = true;
        let recordedEnabled = true;
        let acceptedWhilePending = false;
        for (const e of events) {
          if (e === 'oobSchedule' && world.aws === 'live') world.aws = 'pending';
          else if (e === 'expire' && world.aws === 'pending') world.aws = 'gone';
          else if (e === 'interrupt' && record && world.aws === 'live') world.aws = 'pending';
          else if (e === 'drift' && record) {
            const awsAtRead = world.aws;
            const { report } = await drift(provider, recordedEnabled);
            if (report === 'clean') expect(awsAtRead).toBe('live');
            if (acceptedWhilePending) reach.driftAfterPendingAccept += 1;
          } else if (e === 'accept' && record) {
            if (world.aws === 'pending') acceptedWhilePending = true;
            const r = await drift(provider, recordedEnabled);
            if (r.report === 'drifted') recordedEnabled = r.liveEnabled === true;
          } else if (e === 'destroy' && record) {
            if (world.aws !== 'live') reach.destroyNotLive += 1;
            await expect(
              provider.delete('MyKey', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'us-east-1' })
            ).resolves.toBeUndefined();
            record = false;
          }
        }
      }),
      { seed: SEED, numRuns: RUNS }
    );
    // The shapes the fix guards are reached at the CI seed: a drift after an
    // `--accept` taken on a pending key, and a destroy of a pending or gone key.
    expect(reach.driftAfterPendingAccept).toBeGreaterThanOrEqual(10);
    expect(reach.destroyNotLive).toBeGreaterThanOrEqual(10);
  });
});
