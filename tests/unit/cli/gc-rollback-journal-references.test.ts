import { createHash } from 'node:crypto';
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

const etagOf = (body: string): string => `"${createHash('md5').update(body).digest('hex')}"`;

function listing(objects: Record<string, string>) {
  return Object.entries(objects).map(([key, body]) => ({
    key,
    lastModified: new Date(0),
    size: body.length,
    etag: etagOf(body),
  }));
}

function backend(objects: Record<string, string>) {
  return {
    listRawKeys: vi.fn(async () => Object.keys(objects)),
    listRawObjects: vi.fn(async () => listing(objects)),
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

  const STATE = 'cdkd/App/us-east-1/state.json';
  const JOURNAL = 'cdkd/App/us-east-1/rollback-journal.json';
  const LOCK = 'cdkd/App/us-east-1/lock.json';

  // A store where `events` run, in order, one per object read: a deploy or rollback landing
  // between gc's reads.
  function racingStore(objects: Record<string, string>, events: (() => void)[]) {
    return {
      listRawKeys: vi.fn(async () => Object.keys(objects)),
      listRawObjects: vi.fn(async () => listing(objects)),
      getRawObject: vi.fn(async (key: string) => {
        const body = objects[key] ?? null;
        events.shift()?.();
        return body;
      }),
    };
  }
  const rollbackFinishes = (o: Record<string, string>) => () => {
    o[STATE] = stateNaming(OLD);
    delete o[JOURNAL];
  };
  const deployFails = (o: Record<string, string>) => () => {
    o[STATE] = stateNaming(NEW);
    o[JOURNAL] = journalBody;
  };

  it.each([
    ['a rollback finishes', (o: Record<string, string>) => [rollbackFinishes(o)], true],
    ['a deploy fails', (o: Record<string, string>) => [deployFails(o)], false],
    [
      'a deploy fails and its rollback finishes',
      (o: Record<string, string>) => [deployFails(o), rollbackFinishes(o)],
      false,
    ],
  ] as const)('refuses when %s mid-scan', async (_what, events, journalFirst) => {
    const objects: Record<string, string> = journalFirst
      ? { [STATE]: stateNaming(NEW), [JOURNAL]: journalBody }
      : { [STATE]: stateNaming(OLD) };
    await expect(
      scanReferencedAssets(racingStore(objects, [...events(objects)]), MARKER, logger, account)
    ).rejects.toMatchObject({ code: 'GC_STATE_CHANGED' });
  });

  it('refuses when a lock is held at the end of the scan', async () => {
    const objects: Record<string, string> = { [STATE]: stateNaming(OLD) };
    const store = racingStore(objects, [() => (objects[LOCK] = '{}')]);
    await expect(scanReferencedAssets(store, MARKER, logger, account)).rejects.toMatchObject({
      code: 'GC_LOCKED',
    });
  });

  it('accepts a scan nothing wrote during', async () => {
    const objects: Record<string, string> = { [STATE]: stateNaming(NEW), [JOURNAL]: journalBody };
    const refs = await scanReferencedAssets(racingStore(objects, []), MARKER, logger, account);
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
        MARKER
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
      MARKER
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
      MARKER
    );
    expect(referencing).toEqual([
      'App (us-east-1) (and its pending rollback)',
      'App (us-east-1)',
    ]);
  });

  it('bootstrap --destroy does not read a repository named like an AWS word into an unrelated type', async () => {
    const referencing = await scanStateReferences(
      backend({
        'cdkd/App/us-east-1/state.json': JSON.stringify({
          resources: { Q: { resourceType: 'AWS::SQS::Queue', properties: {} } },
        }),
      }),
      { ...MARKER, containerRepo: 'aws' }
    );
    expect(referencing).toEqual([]);
  });

  it('bootstrap --destroy does not count a CDK bootstrap asset as the cdkd storage', async () => {
    const referencing = await scanStateReferences(
      backend({
        'cdkd/App/us-east-1/state.json': JSON.stringify({
          resources: {
            Fn: {
              properties: { Code: { S3Bucket: 'cdk-hnb659fds-assets-123456789012-us-east-1', S3Key: OLD } },
            },
          },
        }),
      }),
      MARKER
    );
    expect(referencing).toEqual([]);
  });

  it('bootstrap --destroy names a held lock and its remedy before scanning', async () => {
    const store = backend({ [STATE]: stateNaming(OLD), [LOCK]: '{}' });
    const error = await scanStateReferences(store, MARKER).catch((e: Error & { code?: string }) => e);
    expect((error as { code?: string }).code).toBe('ASSET_STORAGE_LOCKED');
    expect((error as Error).message).toContain(LOCK);
    expect((error as Error).message).toContain('cdkd force-unlock');
    expect((error as Error).message).toContain('--stack-region');
    expect(store.getRawObject).not.toHaveBeenCalled();
  });

  it('bootstrap --destroy warns what force-unlock does to a legacy lock key', async () => {
    const error = await scanStateReferences(
      backend({ [STATE]: stateNaming(OLD), 'cdkd/Old/lock.json': '{}' }),
      MARKER
    ).catch((e: Error) => e);
    expect((error as Error).message).toContain('A lock key with no region segment');
    expect((error as Error).message).toContain('old-layout state.json exists');
    expect((error as Error).message).toContain('every region holding its state');
  });

  it('bootstrap --destroy counts a journal it cannot parse as a reference', async () => {
    const referencing = await scanStateReferences(
      backend({ [STATE]: JSON.stringify({ resources: {} }), [JOURNAL]: '{not json' }),
      MARKER
    );
    expect(referencing).toEqual([
      'App (us-east-1) (pending rollback) (rollback-journal.json is not valid JSON; repair or remove it)',
    ]);
  });

  it('lists the changed sources before the locks, and says how many it left out', async () => {
    const objects: Record<string, string> = { [STATE]: stateNaming(OLD) };
    const events = [
      () => {
        for (let i = 0; i < 12; i++) objects[`cdkd/S${i}/us-east-1/lock.json`] = '{}';
        objects[STATE] = stateNaming(NEW);
      },
    ];
    const error = await scanReferencedAssets(racingStore(objects, events), MARKER, logger, account).catch(
      (e: Error) => e
    );
    expect((error as Error).message).toContain(`  - ${STATE}`);
    expect((error as Error).message).toContain('(and 3 more)');
  });

  it('bootstrap --destroy refuses when a deploy or rollback ran during its scan', async () => {
    const objects: Record<string, string> = { [STATE]: stateNaming(OLD) };
    await expect(
      scanStateReferences(racingStore(objects, [deployFails(objects)]), MARKER)
    ).rejects.toMatchObject({ code: 'ASSET_STORAGE_IN_USE' });
  });
});
