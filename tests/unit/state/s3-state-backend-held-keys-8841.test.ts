/**
 * go-to-k/cdkd#8841: every state record the backend reads or writes registers its kept access
 * keys, so no delete of the same process takes one (deploy, rollback, destroy, nested child).
 */
import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({ send: vi.fn().mockResolvedValue({ Account: '999999999999' }), destroy: vi.fn() })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));
vi.mock('../../../src/utils/aws-region-resolver.js', async () => ({
  ...(await vi.importActual<typeof import('../../../src/utils/aws-region-resolver.js')>(
    '../../../src/utils/aws-region-resolver.js'
  )),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { clearBucketRegionCache } from '../../../src/utils/aws-region-resolver.js';
import {
  heldKeyRefusal,
  resetHeldCredentialsForTests,
} from '../../../src/deployment/held-credential-registry.js';
import type { StackState } from '../../../src/types/state.js';

const state = (): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 1,
    supersededResources: [
      {
        logicalId: 'Key',
        supersededAt: 1,
        state: { physicalId: 'AKIAHELDEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } },
        heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
      },
    ],
  }) as unknown as StackState;

describe('the state backend registers kept keys', () => {
  let send: ReturnType<typeof vi.fn>;
  let backend: S3StateBackend;

  beforeEach(() => {
    resetHeldCredentialsForTests();
    clearBucketRegionCache();
    send = vi.fn();
    const client = {
      send,
      destroy: vi.fn(),
      config: {
        region: () => Promise.resolve('us-east-1'),
        credentials: () => Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake' }),
      },
    };
    backend = new S3StateBackend(client as unknown as S3Client, { bucket: 'b', prefix: 'cdkd' }, { region: 'us-east-1' });
  });

  it('on a read', async () => {
    send.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(JSON.stringify(state())) },
      ETag: '"e"',
    });
    await backend.getState('S', 'us-east-1');
    expect(heldKeyRefusal('AKIAHELDEXAMPLE')).toBeDefined();
  });

  it('on a write, before it is sent', async () => {
    send.mockRejectedValue(new Error('write refused'));
    await backend.saveState('S', 'us-east-1', state()).catch(() => undefined);
    expect(heldKeyRefusal('AKIAHELDEXAMPLE')).toBeDefined();
  });
});
