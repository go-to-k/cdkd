// GoneOnlyOnAbsence (CdkdDeleteInFlight.tla:199) requires a typed miss from a read of the target id.
import { FileSystemLifecycle, FileSystemNotFound, FileSystemType, FSxClient } from '@aws-sdk/client-fsx';
import fc from 'fast-check';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

const seed = Number(process.env['CDKD_PBT_SEED'] ?? 9951);
const numRuns = Number(process.env['CDKD_PBT_RUNS'] ?? 120);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('GoneOnlyOnAbsence across FSx variants, refused deletes and their waits', async () => {
  vi.stubEnv('AWS_REGION', 'us-east-2');
  const provider = new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 500 });
  const id = 'fs-0123456789abcdef0';
  const miss = () => new FileSystemNotFound({ message: 'gone', $metadata: {} });
  const send = vi.spyOn(FSxClient.prototype, 'send');
  const reached = new Set<string>();
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...Object.values(FileSystemType)),
      fc.boolean(),
      fc.constantFrom('sent', 'miss', 'joining'),
      fc.oneof(fc.constant('gone'), fc.constant('empty'), fc.constantFrom(...Object.values(FileSystemLifecycle)), fc.string()),
      fc.boolean(),
      async (variant, failedCreateOrphan, initial, status, sameId) => {
        let calls = 0;
        send.mockImplementation((async () => {
          if (++calls === 1) {
            if (initial === 'sent') return {};
            throw miss();
          }
          if (initial === 'joining' && calls === 2) {
            return { FileSystems: [{ FileSystemId: id, Lifecycle: 'DELETING' }] };
          }
          if (calls > (initial === 'joining' ? 3 : 2)) throw new Error('not confirmed');
          if (status === 'gone') throw miss();
          if (status === 'empty') return { FileSystems: [] };
          return { FileSystems: [{ FileSystemId: sameId ? id : 'fs-other', Lifecycle: status }] };
        }) as never);
        const failure = await provider.delete('FileSystem', id, 'AWS::FSx::FileSystem', { FileSystemType: variant }, {
          failedCreateOrphan,
        }).catch((error: unknown) => error);
        reached.add(`${initial}-${status === 'gone' ? 'gone' : 'retained'}`);
        if (status === 'gone') {
          expect(failure).toBeUndefined();
          expect(calls).toBe(initial === 'joining' ? 3 : 2);
        } else {
          expect(isMarkedNotGone(failure)).toBe(true);
        }
      }
    ),
    { seed, numRuns, timeout: 2_000 }
  );
  if (seed === 9951 && numRuns >= 120) expect(reached.size).toBe(6);
}, 30_000);
