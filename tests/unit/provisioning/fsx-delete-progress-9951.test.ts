import { FileSystemNotFound, FSxClient } from '@aws-sdk/client-fsx';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { replacedDeleteFailureVerdict } from '../../../src/deployment/rollback-executor/replaced-survivor.js';
import { isDeleteAccepted, isDeleteStarted } from '../../../src/provisioning/delete-started.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';

const id = 'fs-0123456789abcdef0';
const miss = new FileSystemNotFound({ message: 'Missing', $metadata: {} });
const deleting = { FileSystems: [{ FileSystemId: id, Lifecycle: 'DELETING' }] };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { phase: 'request', prior: [], started: false, accepted: false },
  { phase: 'miss confirmation', prior: [miss], started: true, accepted: false },
  { phase: 'accepted poll', prior: [{}], started: true, accepted: true },
  { phase: 'miss then joined poll', prior: [miss, deleting], started: true, accepted: true },
  { phase: 'refusal then joined poll', prior: [new Error('busy'), deleting], started: true, accepted: true },
])('classifies an access denial during $phase for replacement rollback', async ({ prior, started, accepted }) => {
  vi.stubEnv('AWS_REGION', 'us-east-2');
  const provider = new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 500 });
  const denied = Object.assign(new Error('not authorized'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } });
  const replies = [...prior, denied];
  const send = vi.spyOn(FSxClient.prototype, 'send').mockImplementation((async () => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (!reply) throw new Error('unexpected request');
    return reply;
  }) as never);
  const failure = await provider.delete('Old', id, 'AWS::FSx::FileSystem', {}, {
    expectedRegion: 'us-east-2',
  }).catch((e: unknown) => e);
  expect(failure).toMatchObject({ cause: denied });
  expect(send).toHaveBeenCalledTimes(prior.length + 1);
  expect(replacedDeleteFailureVerdict(failure)).toBe(started ? 'unconfirmed' : 'kept');
  expect(isDeleteStarted(failure)).toBe(started);
  expect(isDeleteAccepted(failure)).toBe(accepted);
  expect(isMarkedNotGone(failure)).toBe(started);
});
