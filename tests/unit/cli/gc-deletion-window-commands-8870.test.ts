/**
 * go-to-k/cdkd#8870: `cdkd gc` and `cdkd bootstrap --destroy` open the deletion window after the
 * confirmation and before deleting: the gc marker goes `running`, the bucket is re-listed against
 * the scan's own listing, and a deploy that finished or started meanwhile refuses the run.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  objects: new Map<string, { body: string; ver: number }>(),
  calls: [] as string[],
  onMarkerRead: undefined as (() => void) | undefined,
  uploadedAt: new Date(0),
  assetObjects: 1,
  images: 0,
  versionPages: 1,
  onDelete: undefined as (() => void) | undefined,
  onList: undefined as (() => void) | undefined,
  onVersions: undefined as (() => void) | undefined,
}));

vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => {
    h.calls.push('marker:read');
    h.onMarkerRead?.();
    return null;
  }),
  writeGcMarker: vi.fn(async (_b: unknown, _r: string, fields: { state: string }, etag: string | null) => {
    h.calls.push(`marker:${fields.state}:${etag ?? 'absent'}`);
    return { etag: `"${fields.state}"` };
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...quiet, child: () => quiet }) };
});
vi.mock('../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn(async () => undefined) }));
vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: vi.fn(async () => undefined),
}));

const s3Send = vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
  const name = cmd.constructor.name;
  h.calls.push(`s3:${name}`);
  if (name === 'ListObjectsV2Command') {
    h.onList?.();
    return {
      Contents: Array.from({ length: h.assetObjects }, (_, i) => ({
        Key: `garbage-${i}.bin`,
        Size: 1,
        LastModified: h.uploadedAt,
      })),
    };
  }
  if (name === 'ListObjectVersionsCommand') {
    h.onVersions?.();
    const page = Number(cmd.input['KeyMarker'] ?? 0) + 1;
    return {
      Versions: [{ Key: `garbage-${page}.bin`, VersionId: 'v1' }],
      ...(page < h.versionPages && { IsTruncated: true, NextKeyMarker: String(page) }),
    };
  }
  if (name === 'DeleteObjectsCommand') h.onDelete?.();
  return {};
});

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return { send: s3Send, destroy: vi.fn() };
    },
    get sts() {
      return { send: async () => ({ Account: '123456789012' }), destroy: vi.fn() };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({
      send: async (cmd: { constructor: { name: string } }) => {
        h.calls.push(`ecr:${cmd.constructor.name}`);
        if (cmd.constructor.name === 'BatchDeleteImageCommand') h.onDelete?.();
        return {
          imageDetails: Array.from({ length: h.images }, (_, i) => ({
            imageDigest: `sha256:${String(i).padStart(64, '0')}`,
            imagePushedAt: h.uploadedAt,
          })),
        };
      },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return { ...actual, S3Client: vi.fn(() => ({ send: s3Send, destroy: vi.fn() })) };
});

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getRawObject: async (key: string) => h.objects.get(key)?.body ?? null,
    listRawKeys: async (prefix: string) => [...h.objects.keys()].filter((k) => k.startsWith(prefix)),
    listRawObjects: async (prefix: string) => {
      h.calls.push(`state:list:${prefix}`);
      return [...h.objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, o]) => ({ key, lastModified: new Date(0), size: 1, etag: `"${o.ver}"` }));
    },
    deleteRawObjects: async (keys: string[]) => {
      h.calls.push('state:delete');
      for (const k of keys) h.objects.delete(k);
    },
    purgeNoncurrentVersions: async () => undefined,
  })),
}));

vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return { ...actual, withErrorHandling: <A extends unknown[]>(fn: (...a: A) => unknown) => fn };
});

import { gcCommand } from '../../../src/cli/commands/gc/command.js';
import {
  listEcrCandidates,
  listS3Candidates,
  stillCandidates,
} from '../../../src/cli/commands/gc/candidates.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { GC_LEASE_MARGIN_MS } from '../../../src/cli/commands/gc/deletion-window.js';
import { bootstrapDestroyCommand } from '../../../src/cli/commands/bootstrap-destroy.js';

const STATE = 'cdkd/App/us-east-1/state.json';
const LOCK = 'cdkd/App/us-east-1/lock.json';
const MARKER_BODY = JSON.stringify({
  assetBucket: 'my-assets',
  containerRepo: 'my-repo',
  assetSupportVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
});

const deployFinished = () => {
  const state = h.objects.get(STATE)!;
  h.objects.set(STATE, { body: state.body, ver: state.ver + 1 });
};
const deployStarted = () => h.objects.set(LOCK, { body: '{}', ver: 1 });

const runGc = () =>
  gcCommand({
    stateBucket: 'cdkd-state',
    region: 'us-east-1',
    olderThan: 30 * 24 * 60 * 60 * 1000,
    dryRun: false,
    yes: true,
    verbose: false,
  });
const runTeardown = (force = false) =>
  bootstrapDestroyCommand({
    stateBucket: 'cdkd-state',
    region: 'us-east-1',
    force,
    includeStateBucket: false,
    yes: true,
    verbose: false,
  });

beforeEach(() => {
  h.objects.clear();
  h.calls.length = 0;
  h.onMarkerRead = undefined;
  h.uploadedAt = new Date(0);
  h.assetObjects = 1;
  h.images = 0;
  h.versionPages = 1;
  h.onDelete = undefined;
  h.onList = undefined;
  h.onVersions = undefined;
  h.objects.set('cdkd-bootstrap/us-east-1.json', { body: MARKER_BODY, ver: 1 });
  h.objects.set(STATE, { body: JSON.stringify({ resources: {}, lastModified: 1 }), ver: 1 });
});

const deletes = () => h.calls.filter((c) => /DeleteObjects|DeleteBucket|DeleteRepository|BatchDeleteImage/.test(c));

describe('cdkd gc re-lists after the confirmation (go-to-k/cdkd#8870)', () => {
  it.each([
    ['a deploy that finished during the prompt', deployFinished, 'GC_STATE_CHANGED'],
    ['a deploy that took its lock during the prompt', deployStarted, 'GC_LOCKED'],
  ])('refuses %s, deleting nothing, and closes the window', async (_label, mutate, code) => {
    h.onMarkerRead = mutate;
    await expect(runGc()).rejects.toMatchObject({ code });
    expect(deletes()).toEqual([]);
    expect(h.calls.filter((c) => c.startsWith('marker:'))).toEqual([
      'marker:read',
      'marker:running:absent',
      'marker:done:"running"',
    ]);
  });

  it('flags running before the re-list, deletes, then writes done', async () => {
    await runGc();
    const at = (c: string) => h.calls.indexOf(c);
    const relist = h.calls.lastIndexOf('state:list:');
    expect(at('marker:running:absent')).toBeGreaterThan(-1);
    expect(at('marker:running:absent')).toBeLessThan(relist);
    expect(relist).toBeLessThan(at('s3:DeleteObjectsCommand'));
    expect(at('s3:DeleteObjectsCommand')).toBeLessThan(at('marker:done:"running"'));
  });
});

describe('cdkd gc re-lists its candidates under the running marker (go-to-k/cdkd#8870)', () => {
  it('keeps a planned object a deploy uploaded again during the prompt', async () => {
    h.onMarkerRead = () => {
      h.uploadedAt = new Date();
    };
    await runGc();
    expect(h.calls.filter((c) => c === 's3:ListObjectsV2Command')).toHaveLength(2);
    expect(h.calls).not.toContain('s3:DeleteObjectsCommand');
    expect(h.calls.at(-1)).toBe('marker:done:"running"');
  });

  it('keeps a planned image pushed again during the prompt', async () => {
    h.assetObjects = 0;
    h.images = 1;
    h.onMarkerRead = () => {
      h.uploadedAt = new Date();
    };
    await runGc();
    expect(h.calls.filter((c) => c === 'ecr:DescribeImagesCommand')).toHaveLength(2);
    expect(h.calls).not.toContain('ecr:BatchDeleteImageCommand');
    expect(h.calls.at(-1)).toBe('marker:done:"running"');
  });

  it('a lease refusal after a list page stops the listing as itself, not as an AWS failure', async () => {
    let call = 0;
    const pages = vi.fn(async () => {
      const more = ++call === 1;
      return {
        Contents: [{ Key: 'a', Size: 1, LastModified: new Date(0) }],
        IsTruncated: more,
        ...(more && { NextContinuationToken: 't', nextToken: 't' }),
        imageDetails: [],
      };
    });
    const refusal = new CdkdError('stopped', 'GC_CONCURRENT_RUN');
    const stop = () => {
      throw refusal;
    };
    const refs = { s3Keys: new Set<string>(), imageTags: new Set<string>(), imageDigests: new Set<string>() };
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
    await expect(
      listS3Candidates({ send: pages } as never, 'b', '123456789012', refs, Date.now(), log, stop)
    ).rejects.toBe(refusal);
    expect(pages).toHaveBeenCalledTimes(1);
    pages.mockClear();
    call = 0;
    await expect(listEcrCandidates({ send: pages } as never, 'r', refs, Date.now(), log, stop)).rejects.toBe(
      refusal
    );
    expect(pages).toHaveBeenCalledTimes(1);
  });

  it('never adds a candidate the confirmed plan lacked', () => {
    const planned = [{ key: 'a' }, { key: 'b' }];
    const relisted = [{ key: 'b' }, { key: 'c' }];
    expect(stillCandidates(planned, relisted, (c) => c.key)).toEqual([{ key: 'b' }]);
    expect(stillCandidates([], relisted, (c) => c.key)).toEqual([]);
  });

  it('re-lists only after running is written', async () => {
    await runGc();
    const relist = h.calls.lastIndexOf('s3:ListObjectsV2Command');
    expect(h.calls.indexOf('marker:running:absent')).toBeLessThan(relist);
    expect(relist).toBeLessThan(h.calls.indexOf('s3:DeleteObjectsCommand'));
  });
});

describe('cdkd bootstrap --destroy re-lists after the confirmation (go-to-k/cdkd#8870)', () => {
  it.each([
    ['a deploy that finished during the prompt', deployFinished, 'GC_STATE_CHANGED'],
    ['a deploy that took its lock during the prompt', deployStarted, 'GC_LOCKED'],
  ])('refuses %s, deleting nothing, and closes the window', async (_label, mutate, code) => {
    h.onMarkerRead = mutate;
    await expect(runTeardown()).rejects.toMatchObject({ code });
    expect(deletes()).toEqual([]);
    expect(h.calls).not.toContain('state:delete');
    expect(h.objects.has('cdkd-bootstrap/us-east-1.json')).toBe(true);
    expect(h.calls.at(-1)).toBe('marker:done:"running"');
  });

  it('brackets the bucket, repository and marker deletion with running and done', async () => {
    await runTeardown();
    const at = (c: string) => h.calls.indexOf(c);
    expect(at('marker:running:absent')).toBeLessThan(h.calls.lastIndexOf('state:list:'));
    expect(h.calls.lastIndexOf('state:list:')).toBeLessThan(at('s3:DeleteObjectsCommand'));
    expect(at('ecr:DeleteRepositoryCommand')).toBeLessThan(at('state:delete'));
    expect(at('state:delete')).toBeLessThan(at('marker:done:"running"'));
  });

  it('--force skips the scan and so the re-list, but still brackets the deletion', async () => {
    h.onMarkerRead = deployFinished;
    await runTeardown(true);
    expect(h.calls).not.toContain('state:list:');
    expect(h.calls.filter((c) => c.startsWith('marker:'))).toEqual([
      'marker:read',
      'marker:running:absent',
      'marker:done:"running"',
    ]);
    expect(deletes().length).toBeGreaterThan(0);
  });
});

describe('the deletion heartbeats between chunks (go-to-k/cdkd#8870)', () => {
  const realNow = Date.now();
  let offset = 0;
  beforeEach(() => {
    offset = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow + offset);
    // Each delete call takes longer than the heartbeat interval.
    h.onDelete = () => {
      offset += 2 * 60 * 1000;
    };
  });
  const beats = () => h.calls.filter((c) => c.startsWith('marker:running:"'));

  it('gc renews running after a long candidate re-list, before its first delete', async () => {
    let lists = 0;
    h.onList = () => {
      if (++lists === 2) offset += 2 * 60 * 1000;
    };
    await runGc();
    const beat = h.calls.indexOf('marker:running:"running"');
    expect(beat).toBeGreaterThan(h.calls.lastIndexOf('s3:ListObjectsV2Command'));
    expect(beat).toBeLessThan(h.calls.indexOf('s3:DeleteObjectsCommand'));
  });

  it('gc stops after a candidate re-list page that ran past the lease, deleting nothing', async () => {
    let lists = 0;
    h.onList = () => {
      if (++lists === 2) offset += GC_LEASE_MARGIN_MS;
    };
    await expect(runGc()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
    expect(h.calls).not.toContain('s3:DeleteObjectsCommand');
    expect(h.calls.at(-1)).toBe('marker:done:"running"');
  });

  it('bootstrap --destroy stops after a version page that ran past the lease, deleting nothing', async () => {
    h.onVersions = () => {
      offset += GC_LEASE_MARGIN_MS;
    };
    await expect(runTeardown()).rejects.toMatchObject({ code: 'GC_CONCURRENT_RUN' });
    expect(h.calls).not.toContain('s3:DeleteObjectsCommand');
    expect(h.calls).not.toContain('ecr:DeleteRepositoryCommand');
    expect(h.calls.at(-1)).toBe('marker:done:"running"');
  });

  it('gc renews running between S3 delete chunks', async () => {
    h.assetObjects = 1001;
    await runGc();
    expect(beats()).toEqual(['marker:running:"running"']);
  });

  it('gc renews running between ECR delete chunks', async () => {
    h.assetObjects = 0;
    h.images = 101;
    await runGc();
    expect(beats()).toEqual(['marker:running:"running"']);
  });

  it('bootstrap --destroy renews running between version pages and before the repository', async () => {
    h.versionPages = 2;
    await runTeardown();
    expect(beats()).toEqual(['marker:running:"running"', 'marker:running:"running"']);
    const lastBeat = h.calls.lastIndexOf('marker:running:"running"');
    expect(lastBeat).toBeLessThan(h.calls.indexOf('ecr:DeleteRepositoryCommand'));
  });
});
