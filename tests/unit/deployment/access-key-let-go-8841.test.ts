/**
 * go-to-k/cdkd#8841 (Codex M41): a key the operation lets go (Retain, `--orphan`) stops being the
 * stack's own at once, though the state it loaded still records it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});

import { provisionDelete } from '../../../src/deployment/deploy-engine/delete.js';
import {
  recordStackAccessKeys,
  strippableAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const KEY = 'AKIAKEPTEXAMPLE';
const record = (): ResourceState =>
  ({ physicalId: KEY, resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'u' } }) as ResourceState;

describe('a template removal of a key under DeletionPolicy: Retain', () => {
  it('lets the key go, though the loaded state still records it', async () => {
    const loaded = { resources: { Key: record() } } as unknown as StackState;
    const live: Record<string, ResourceState> = { Key: record() };
    const deps = {
      owner: {},
      options: {},
      stateBackend: {},
      stackRegion: 'us-east-1',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never;
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(loaded);
      expect(strippableAccessKey(KEY)).toBe(true);
      await provisionDelete(
        deps,
        'Key',
        { logicalId: 'Key', changeType: 'DELETE', resourceType: 'AWS::IAM::AccessKey' },
        live,
        'S',
        { Resources: { Key: { Type: 'AWS::IAM::AccessKey', DeletionPolicy: 'Retain' } } } as never
      );
      expect(live['Key']).toBeUndefined();
      expect(strippableAccessKey(KEY)).toBe(false);
    });
  });
});
