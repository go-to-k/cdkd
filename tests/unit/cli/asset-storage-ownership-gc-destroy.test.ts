/**
 * `cdkd gc` and `cdkd bootstrap --destroy` check that cdkd owns the asset storage the marker names
 * before anything is listed, planned or deleted. A legacy marker (no `*Tagged` fields) is trusted as
 * the record an earlier bootstrap made and costs no tag read.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const h = vi.hoisted(() => ({
  objects: new Map<string, string>(),
  calls: [] as string[],
  bucketTags: [] as { Key: string; Value: string }[] | Error,
  repoTags: [] as { Key: string; Value: string }[] | Error,
  repoExists: true,
  cfn: 'unowned' as 'owned' | 'unowned' | 'denied',
}));

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async (cmd: { constructor: { name: string }; input: { PhysicalResourceId?: string } }) => {
        h.calls.push(`cfn:${cmd.constructor.name}`);
        if (h.cfn === 'denied') {
          throw Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
        }
        if (h.cfn === 'owned') return { StackResources: [{ StackName: 'CDKToolkit' }] };
        throw Object.assign(new Error(`Stack for ${cmd.input.PhysicalResourceId} does not exist`), {
          name: 'ValidationError',
        });
      },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => null),
  writeGcMarker: vi.fn(async (_b: unknown, _r: string, fields: { state: string }) => ({
    etag: `"${fields.state}"`,
  })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...quiet, child: () => quiet }) };
});
vi.mock('../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn(async () => undefined) }));
vi.mock('../../../src/utils/bucket-region-client.js', () => ({
  rebuildClientForBucketRegion: vi.fn(async () => undefined),
}));

const s3Send = vi.fn(async (cmd: { constructor: { name: string } }) => {
  const name = cmd.constructor.name;
  h.calls.push(`s3:${name}`);
  if (name === 'GetBucketTaggingCommand') {
    if (h.bucketTags instanceof Error) throw h.bucketTags;
    if (h.bucketTags.length === 0) throw Object.assign(new Error('x'), { name: 'NoSuchTagSet' });
    return { TagSet: h.bucketTags };
  }
  if (name === 'ListObjectsV2Command') {
    return { Contents: [{ Key: 'garbage.bin', Size: 1, LastModified: new Date(0) }] };
  }
  if (name === 'ListObjectVersionsCommand') {
    return { Versions: [{ Key: 'garbage.bin', VersionId: 'v1' }] };
  }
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
        const name = cmd.constructor.name;
        h.calls.push(`ecr:${name}`);
        if (name === 'DescribeRepositoriesCommand') {
          if (!h.repoExists) {
            throw Object.assign(new Error('x'), { name: 'RepositoryNotFoundException' });
          }
          return { repositories: [{ repositoryArn: 'arn:aws:ecr:us-east-1:123456789012:repository/r' }] };
        }
        if (name === 'ListTagsForResourceCommand') {
          if (h.repoTags instanceof Error) throw h.repoTags;
          return { tags: h.repoTags };
        }
        return {
          imageDetails: [{ imageDigest: `sha256:${'0'.repeat(64)}`, imagePushedAt: new Date(0) }],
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
    getRawObject: async (key: string) => h.objects.get(key) ?? null,
    listRawKeys: async (prefix: string) => [...h.objects.keys()].filter((k) => k.startsWith(prefix)),
    listRawObjects: async (prefix: string) =>
      [...h.objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key, lastModified: new Date(0), size: 1, etag: '"1"' })),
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
import { bootstrapDestroyCommand } from '../../../src/cli/commands/bootstrap-destroy.js';

const MARKER_KEY = 'cdkd-bootstrap/us-east-1.json';
const OWNED = [{ Key: 'cdkd:asset-storage', Value: 'true' }];
const denied = () => Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });

function marker(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    assetBucket: 'my-assets',
    containerRepo: 'my-repo',
    assetSupportVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...fields,
  });
}

const commands = {
  gc: () =>
    gcCommand({
      stateBucket: 'cdkd-state',
      region: 'us-east-1',
      olderThan: 30 * 24 * 60 * 60 * 1000,
      dryRun: false,
      yes: true,
      verbose: false,
    }),
  destroy: () =>
    bootstrapDestroyCommand({
      stateBucket: 'cdkd-state',
      region: 'us-east-1',
      force: false,
      includeStateBucket: false,
      yes: true,
      verbose: false,
    }),
};

const DELETE_CALL = /Delete|BatchDeleteImage|state:delete/;
const deletes = () => h.calls.filter((c) => DELETE_CALL.test(c));
/** The deletes that reach the asset storage itself, per command. */
const ASSET_DELETES = {
  gc: ['s3:DeleteObjectsCommand', 'ecr:BatchDeleteImageCommand'],
  destroy: ['s3:DeleteObjectsCommand', 's3:DeleteBucketCommand', 'ecr:DeleteRepositoryCommand'],
};
const assetListings = () =>
  h.calls.filter((c) => /ListObjectsV2|ListObjectVersions|DescribeImages/.test(c));

beforeEach(() => {
  h.objects.clear();
  h.calls.length = 0;
  h.bucketTags = OWNED;
  h.repoTags = OWNED;
  h.repoExists = true;
  h.cfn = 'unowned';
});

describe.each(Object.keys(commands) as (keyof typeof commands)[])('cdkd %s', (command) => {
  const runIt = commands[command];

  it('a legacy marker is trusted: deletes as before and reads no tag', async () => {
    h.objects.set(MARKER_KEY, marker());
    h.bucketTags = denied();
    h.repoTags = denied();
    await runIt();
    expect(h.calls.filter((c) => /Tagging|ListTagsForResource/.test(c))).toEqual([]);
    expect(h.calls).toEqual(expect.arrayContaining(ASSET_DELETES[command]));
  });

  it('a legacy marker naming CDK-shaped storage CloudFormation does not own deletes as before', async () => {
    h.objects.set(
      MARKER_KEY,
      marker({
        assetBucket: 'cdk-myq-assets-123456789012-us-east-1',
        containerRepo: 'cdk-myq-container-assets-123456789012-us-east-1',
      })
    );
    await runIt();
    expect(h.calls.filter((c) => c === 'cfn:DescribeStackResourcesCommand')).toHaveLength(2);
    expect(h.calls).toEqual(expect.arrayContaining(ASSET_DELETES[command]));
  });

  it('a marker naming no CDK-shaped storage never asks CloudFormation', async () => {
    h.objects.set(MARKER_KEY, marker());
    await runIt();
    expect(h.calls.filter((c) => c.startsWith('cfn:'))).toEqual([]);
  });

  it('a tagged marker with the tag present deletes as before', async () => {
    h.objects.set(MARKER_KEY, marker({ assetBucketTagged: true, containerRepoTagged: true }));
    await runIt();
    expect(h.calls).toContain('s3:GetBucketTaggingCommand');
    expect(h.calls).toContain('ecr:ListTagsForResourceCommand');
    expect(h.calls).toEqual(expect.arrayContaining(ASSET_DELETES[command]));
  });

  it('skips a tag-verified bucket and repository that are gone, touching neither', async () => {
    h.objects.set(MARKER_KEY, marker({ assetBucketTagged: true, containerRepoTagged: true }));
    h.bucketTags = Object.assign(new Error('x'), { name: 'NoSuchBucket' });
    h.repoExists = false;
    await runIt();
    expect(h.calls.filter((c) => ASSET_DELETES[command].includes(c))).toEqual([]);
    expect(assetListings()).toEqual([]);
  });

  // The population: every refusal leaves every delete (and every asset listing) unsent.
  it.each<[string, () => void, string]>([
    [
      'a legacy marker naming a CloudFormation-owned CDK bootstrap bucket',
      () => {
        h.objects.set(MARKER_KEY, marker({ assetBucket: 'cdk-hnb659fds-assets-123456789012-us-east-1' }));
        h.cfn = 'owned';
      },
      'ASSET_STORAGE_NOT_OWNED',
    ],
    [
      'a legacy marker naming a CloudFormation-owned CDK bootstrap repository',
      () => {
        h.objects.set(
          MARKER_KEY,
          marker({ containerRepo: 'cdk-hnb659fds-container-assets-123456789012-us-east-1' })
        );
        h.cfn = 'owned';
      },
      'ASSET_STORAGE_NOT_OWNED',
    ],
    [
      'a legacy marker naming CDK-shaped storage when CloudFormation cannot be asked',
      () => {
        h.objects.set(MARKER_KEY, marker({ assetBucket: 'cdk-hnb659fds-assets-123456789012-us-east-1' }));
        h.cfn = 'denied';
      },
      'ASSET_STORAGE_OWNERSHIP_UNREAD',
    ],
    [
      'a marker naming the state bucket as the asset bucket',
      () => h.objects.set(MARKER_KEY, marker({ assetBucket: 'cdkd-state' })),
      'ASSET_STORAGE_NOT_OWNED',
    ],
    [
      'a tagged marker whose bucket lost the tag',
      () => {
        h.objects.set(MARKER_KEY, marker({ assetBucketTagged: true }));
        h.bucketTags = [];
      },
      'ASSET_STORAGE_NOT_OWNED',
    ],
    [
      'a tagged marker whose repository lost the tag',
      () => {
        h.objects.set(MARKER_KEY, marker({ containerRepoTagged: true }));
        h.repoTags = [{ Key: 'cdkd:asset-storage', Value: 'no' }];
      },
      'ASSET_STORAGE_NOT_OWNED',
    ],
    [
      'a tagged marker whose bucket tags cannot be read (AccessDenied)',
      () => {
        h.objects.set(MARKER_KEY, marker({ assetBucketTagged: true }));
        h.bucketTags = denied();
      },
      'ASSET_STORAGE_OWNERSHIP_UNREAD',
    ],
    [
      'a tagged marker whose repository tags cannot be read (AccessDenied)',
      () => {
        h.objects.set(MARKER_KEY, marker({ containerRepoTagged: true }));
        h.repoTags = Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      },
      'ASSET_STORAGE_OWNERSHIP_UNREAD',
    ],
  ])('refuses %s, before any listing or delete', async (_label, arrange, code) => {
    arrange();
    await expect(runIt()).rejects.toMatchObject({ code });
    expect(deletes()).toEqual([]);
    expect(assetListings()).toEqual([]);
  });
});

describe('bootstrap --destroy --include-state-bucket', () => {
  it('refuses a CDK-shaped state bucket before any AWS call past the identity', async () => {
    await expect(
      bootstrapDestroyCommand({
        stateBucket: 'cdk-hnb659fds-assets-123456789012-us-east-1',
        region: 'us-east-1',
        force: true,
        includeStateBucket: true,
        yes: true,
        verbose: false,
      })
    ).rejects.toMatchObject({ code: 'ASSET_STORAGE_CDK_BOOTSTRAP_NAME' });
    expect(h.calls).toEqual([]);
  });
});

describe('every asset-storage delete site is covered by the matrix above', () => {
  // A new file sending one of these must run the ownership check first and join the matrix.
  const DELETE_COMMANDS = /new (DeleteObjectsCommand|DeleteBucketCommand|DeleteRepositoryCommand|BatchDeleteImageCommand)\(/;
  const KNOWN = [
    'src/cli/commands/bootstrap-destroy.ts',
    'src/cli/commands/gc/candidates.ts',
    // State-bucket migration: never touches asset storage.
    'src/cli/commands/state-migrate.ts',
  ];

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
  }

  it('the files under src/cli/commands that send a delete command are exactly the known ones', () => {
    const root = join(__dirname, '../../..');
    const found = walk(join(root, 'src/cli/commands'))
      .filter((f) => DELETE_COMMANDS.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f))
      .sort();
    expect(found.length).toBeGreaterThan(0);
    expect(found).toEqual([...KNOWN].sort());
  });

  it('both commands that drive those deletes call the ownership check', () => {
    const root = join(__dirname, '../../..');
    for (const file of ['src/cli/commands/gc/command.ts', 'src/cli/commands/bootstrap-destroy.ts']) {
      expect(readFileSync(join(root, file), 'utf8'), file).toMatch(/await assertAssetStorageOwned\(/);
    }
  });
});
