import { describe, it, expect, vi } from 'vite-plus/test';
import { scanReferencedAssets } from '../../../src/cli/commands/gc/scan.js';
import { scanStateReferences } from '../../../src/cli/commands/bootstrap-destroy.js';
import type { BootstrapMarker } from '../../../src/assets/asset-storage.js';

const BUCKET = 'cdkd-assets-123456789012-us-east-1';
const MARKER = {
  assetBucket: BUCKET,
  containerRepo: 'cdkd-container-assets-123456789012-us-east-1',
} as BootstrapMarker;
const OLD = `${'a'.repeat(64)}.zip`;
const NEW = `${'b'.repeat(64)}.zip`;

const stateBody = JSON.stringify({
  version: 2,
  stackName: 'App',
  region: 'us-east-1',
  resources: {
    Fn: {
      physicalId: 'App-Fn',
      resourceType: 'AWS::Lambda::Function',
      properties: { Code: { S3Bucket: BUCKET, S3Key: NEW } },
    },
  },
  outputs: {},
});

const journalBody = JSON.stringify({
  journalVersion: 1,
  stackName: 'App',
  region: 'us-east-1',
  segments: [
    {
      timestamp: 1,
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [
        {
          logicalId: 'Fn',
          changeType: 'UPDATE',
          resourceType: 'AWS::Lambda::Function',
          previousState: {
            physicalId: 'App-Fn',
            resourceType: 'AWS::Lambda::Function',
            properties: { Code: { S3Bucket: BUCKET, S3Key: OLD } },
          },
        },
      ],
    },
  ],
});

function backend(objects: Record<string, string>) {
  return {
    listRawKeys: vi.fn(async () => Object.keys(objects)),
    getRawObject: vi.fn(async (key: string) => objects[key] ?? null),
  };
}

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const account = { stateBucket: 'cdkd-state-123456789012' };

describe('gc reads a pending rollback journal for asset references', () => {
  it('protects the old asset a pending rollback restores, under any prefix', async () => {
    for (const prefix of ['cdkd', 'team/a']) {
      const refs = await scanReferencedAssets(
        backend({
          [`${prefix}/App/us-east-1/state.json`]: stateBody,
          [`${prefix}/App/us-east-1/rollback-journal.json`]: journalBody,
        }),
        MARKER,
        logger,
        account
      );
      expect(refs.s3Keys.has(OLD)).toBe(true);
      expect(refs.s3Keys.has(NEW)).toBe(true);
    }
  });

  it('refuses the run on a journal that is not valid JSON, without quoting it', async () => {
    // V8's SyntaxError quotes a body this short whole, so a leak through the message, cause or
    // debug log would carry it.
    const secret = 'hunter2xyz';
    expect(() => JSON.parse(secret)).toThrow(secret);
    const debug = vi.fn();
    const error = await scanReferencedAssets(
      backend({
        'cdkd/App/us-east-1/state.json': stateBody,
        'cdkd/App/us-east-1/rollback-journal.json': secret,
      }),
      MARKER,
      { ...(logger as object), debug } as never,
      account
    ).catch((e: unknown) => e as Error & { code?: string });
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('GC_STATE_UNREADABLE');
    expect((error as Error).message).toContain('rollback-journal.json');
    expect((error as Error).message).not.toContain(secret);
    expect(String((error as Error).cause ?? '')).not.toContain(secret);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  });

  const stateNaming = (key: string) => stateBody.replace(NEW, key);

  it('keeps the asset when a rollback finishes between reading the journal and the state', async () => {
    const objects: Record<string, string> = {
      'cdkd/App/us-east-1/state.json': stateNaming(NEW),
      'cdkd/App/us-east-1/rollback-journal.json': journalBody,
    };
    let rolledBack = false;
    const store = {
      listRawKeys: vi.fn(async () => Object.keys(objects)),
      getRawObject: vi.fn(async (key: string) => {
        const body = objects[key] ?? null;
        // The rollback lands right after whichever file gc reads first.
        if (!rolledBack) {
          rolledBack = true;
          objects['cdkd/App/us-east-1/state.json'] = stateNaming(OLD);
          delete objects['cdkd/App/us-east-1/rollback-journal.json'];
        }
        return body;
      }),
    };
    const refs = await scanReferencedAssets(store, MARKER, logger, account);
    expect(refs.s3Keys.has(OLD)).toBe(true);
  });

  it('keeps the asset when a deploy fails between reading the journal and the state', async () => {
    const objects: Record<string, string> = {
      'cdkd/App/us-east-1/state.json': stateNaming(OLD),
    };
    const store = {
      listRawKeys: vi.fn(async () => Object.keys(objects)),
      getRawObject: vi.fn(async (key: string) => {
        if (key.endsWith('/state.json') && !('cdkd/App/us-east-1/rollback-journal.json' in objects)) {
          objects['cdkd/App/us-east-1/state.json'] = stateNaming(NEW);
          objects['cdkd/App/us-east-1/rollback-journal.json'] = journalBody;
        }
        return objects[key] ?? null;
      }),
    };
    const refs = await scanReferencedAssets(store, MARKER, logger, account);
    expect(refs.s3Keys.has(OLD)).toBe(true);
  });

  it('bootstrap --destroy sees a reference in base64 UserData or an upper-cased host', async () => {
    const userData = Buffer.from(
      `#!/bin/bash\naws s3 cp s3://${BUCKET}/${OLD} /tmp/x\n`,
      'utf8'
    ).toString('base64');
    const upperHost = `https://${BUCKET.toUpperCase()}.S3.US-EAST-1.AMAZONAWS.COM/${OLD}`;
    for (const value of [userData, upperHost]) {
      const referencing = await scanStateReferences(
        backend({
          'cdkd/App/us-east-1/state.json': JSON.stringify({ resources: { R: { properties: { V: value } } } }),
        }),
        [BUCKET, MARKER.containerRepo]
      );
      expect(referencing).toEqual(['App (us-east-1)']);
    }
  });

  it('does not read journals when the region has no asset storage', async () => {
    const store = backend({
      'cdkd/App/us-east-1/state.json': stateBody,
      'cdkd/App/us-east-1/rollback-journal.json': '{not json',
    });
    await scanReferencedAssets(store, null, logger, account, { referenced: new Set() });
    expect(store.getRawObject).not.toHaveBeenCalledWith('cdkd/App/us-east-1/rollback-journal.json');
  });

  it('bootstrap --destroy names a stack whose pending rollback alone references the storage', async () => {
    const referencing = await scanStateReferences(
      backend({
        'cdkd/App/us-east-1/state.json': JSON.stringify({ resources: {} }),
        'cdkd/App/us-east-1/rollback-journal.json': journalBody,
      }),
      [BUCKET]
    );
    expect(referencing).toEqual(['App (us-east-1) (pending rollback)']);
  });

  it('bootstrap --destroy counts a stack named by both files once, and keeps prefixes apart', async () => {
    const referencing = await scanStateReferences(
      backend({
        'cdkd/App/us-east-1/state.json': stateBody,
        'cdkd/App/us-east-1/rollback-journal.json': journalBody,
        'team/App/us-east-1/state.json': stateBody,
      }),
      [BUCKET]
    );
    expect(referencing).toEqual([
      'App (us-east-1) (and its pending rollback)',
      'App (us-east-1)',
    ]);
  });
});
