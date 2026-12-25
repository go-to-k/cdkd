/**
 * Which objects in a state bucket cdkd wrote, and the two gates built on it: a teardown that
 * empties the bucket, and a bootstrap that reconfigures an existing one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  ADOPT_EXISTING_STATE_BUCKET_FLAG,
  assertStateBucketHoldsOnlyCdkdObjects,
  foreignStateBucketKeys,
  isDefaultStateBucketName,
  stateBucketAdoptionBasis,
} from '../../../src/cli/commands/state-bucket-ownership.js';

const ACCOUNT = '123456789012';

describe('foreignStateBucketKeys', () => {
  it('keeps every key a cdkd state bucket holds under the default prefix and the root namespaces', () => {
    const keys = [
      'cdkd/App/us-east-1/state.json',
      'cdkd/App/us-east-1/lock.json',
      'cdkd/App/us-east-1/rollback-journal.json',
      'cdkd/App/us-east-1/stack-instance.json',
      'cdkd/App/us-east-1/create-tokens.json',
      'cdkd/App/us-east-1/retained.json',
      'cdkd/App/us-east-1/deployments/run-1.jsonl',
      'cdkd/App/us-east-1/deployments/index.json',
      'cdkd/_index/us-east-1/exports.json',
      'cdkd/_refactor/pending.json',
      'cdkd/App/state.json',
      '_cdkd-registry/us-east-1/App.json',
      '_cdkd-gc/us-east-1.json',
      'cdkd-bootstrap/us-east-1.json',
      'custom-resource-responses/cdkd-1-abc.json',
      'wait-condition-signals/Handle-uuid.json',
      'cdkd-migrate-tmp/App/1.json',
    ];
    expect(foreignStateBucketKeys(keys)).toEqual([]);
  });

  it('keeps everything under a custom prefix a regional stack file proves, nested prefixes too', () => {
    const keys = [
      'team/cdkd/App/eu-west-1/state.json',
      'team/cdkd/App/eu-west-1/old-layout-file.json',
      'other/Svc/ap-northeast-1/lock.json',
      'other/Svc/ap-northeast-1/deployments/x.jsonl',
    ];
    expect(foreignStateBucketKeys(keys)).toEqual([]);
  });

  it('a legacy region-less stack file is cdkd’s, but does not vouch for its prefix', () => {
    expect(foreignStateBucketKeys(['ancient/App/state.json', 'ancient/notes.txt'])).toEqual([
      'ancient/notes.txt',
    ]);
  });

  it('an empty --state-prefix: the stack files at the root are cdkd’s, nothing else', () => {
    expect(foreignStateBucketKeys(['App/us-east-1/state.json', 'App/readme.md'])).toEqual([
      'App/readme.md',
    ]);
  });

  it('flags objects at the root and under prefixes no cdkd file proves', () => {
    const keys = [
      'cdkd/App/us-east-1/state.json',
      'report.csv',
      'photos/2024/lock.json',
      'photos/2024/a.jpg',
      'backups/db.dump',
      'cdkd-bootstrap',
    ];
    expect(foreignStateBucketKeys(keys)).toEqual([
      'report.csv',
      'photos/2024/a.jpg',
      'backups/db.dump',
      'cdkd-bootstrap',
    ]);
  });

  it('an empty bucket holds nothing foreign', () => {
    expect(foreignStateBucketKeys([])).toEqual([]);
  });
});

describe('isDefaultStateBucketName', () => {
  it.each([
    [`cdkd-state-${ACCOUNT}`, true],
    [`cdkd-state-${ACCOUNT}-us-east-1`, true],
    [`cdkd-state-${ACCOUNT}-demo-app`, false],
    [`cdkd-state-999999999999`, false],
    ['my-team-state', false],
  ])('%s → %s', (name, expected) => {
    expect(isDefaultStateBucketName(name, ACCOUNT)).toBe(expected);
  });
});

/** A bucket whose version listing returns `pages`, and whose tags are `tags` (or the error). */
function bucket(pages: string[][], tags: { Key: string; Value: string }[] | Error = []) {
  const calls: string[] = [];
  let page = 0;
  const send = vi.fn(async (cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'GetBucketTaggingCommand') {
      if (tags instanceof Error) throw tags;
      if (tags.length === 0) throw Object.assign(new Error('x'), { name: 'NoSuchTagSet' });
      return { TagSet: tags };
    }
    if (name === 'ListObjectVersionsCommand') {
      const keys = pages[page] ?? [];
      page++;
      return {
        Versions: keys.map((Key) => ({ Key, VersionId: 'v' })),
        IsTruncated: page < pages.length,
        ...(page < pages.length && { NextKeyMarker: `m${page}`, NextVersionIdMarker: 'v' }),
      };
    }
    throw new Error(`unexpected ${name}`);
  });
  return { s3: { send }, calls };
}

describe('stateBucketAdoptionBasis (bootstrap --force / --state-kms-key-id on an existing bucket)', () => {
  const run = (b: ReturnType<typeof bucket>, name = 'team-state', adopt = false) =>
    stateBucketAdoptionBasis({ s3: b.s3, bucket: name, accountId: ACCOUNT, adopt, change: '--force' });

  it('the default name is cdkd’s own and costs no call', async () => {
    const b = bucket([['report.csv']]);
    await expect(run(b, `cdkd-state-${ACCOUNT}`)).resolves.toBe('default-name');
    expect(b.calls).toEqual([]);
  });

  it('a bucket cdkd tagged is taken without a listing, whatever it holds', async () => {
    const b = bucket([['report.csv']], [{ Key: 'cdkd:state-bucket', Value: 'true' }]);
    await expect(run(b)).resolves.toBe('tagged');
    expect(b.calls).toEqual(['GetBucketTaggingCommand']);
  });

  it('an untagged bucket an earlier cdkd set up (only cdkd objects, or empty) is taken', async () => {
    await expect(run(bucket([['cdkd/App/us-east-1/state.json']]))).resolves.toBe('cdkd-objects-only');
    await expect(run(bucket([[]]))).resolves.toBe('cdkd-objects-only');
  });

  it('a custom prefix whose stacks were all destroyed is still proven by noncurrent versions', async () => {
    const b = bucket([['team/App/us-east-1/state.json', 'team/App/us-east-1/deployments/index.json']]);
    await expect(run(b)).resolves.toBe('cdkd-objects-only');
  });

  it('refuses a bucket holding objects cdkd did not write, naming them and the flag', async () => {
    await expect(run(bucket([['cdkd/App/us-east-1/state.json', 'report.csv']]))).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
      message: expect.stringMatching(new RegExp(`report\\.csv[\\s\\S]*${ADOPT_EXISTING_STATE_BUCKET_FLAG}`)),
    });
  });

  it('the flag adopts it', async () => {
    await expect(run(bucket([['report.csv']]), 'team-state', true)).resolves.toBe('flag');
  });

  it('a denied tag read leaves the content check to decide', async () => {
    const denied = Object.assign(new Error('d'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    await expect(run(bucket([['report.csv']], denied))).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
    });
    await expect(run(bucket([['cdkd/App/us-east-1/lock.json']], denied))).resolves.toBe(
      'cdkd-objects-only'
    );
  });
});

describe('assertStateBucketHoldsOnlyCdkdObjects (a teardown that empties the bucket)', () => {
  const run = (b: ReturnType<typeof bucket>) =>
    assertStateBucketHoldsOnlyCdkdObjects({
      s3: b.s3,
      bucket: 'team-state',
      accountId: ACCOUNT,
      action: '--include-state-bucket',
      remedy: 'Remedy.',
    });

  it('refuses when any version, on any page, is not cdkd’s', async () => {
    await expect(run(bucket([['cdkd/App/us-east-1/lock.json'], ['old/report.csv']]))).rejects.toMatchObject({
      code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS',
      message: expect.stringMatching(/old\/report\.csv[\s\S]*Refusing --include-state-bucket[\s\S]*Remedy\./),
    });
  });

  it('passes a bucket of cdkd objects, and its page check then refuses a foreign key that appeared', async () => {
    const check = await run(bucket([['cdkd/App/us-east-1/lock.json']]));
    expect(() => check(['cdkd/App/us-east-1/state.json'])).not.toThrow();
    expect(() => check(['late.txt'])).toThrow(
      expect.objectContaining({ code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS' })
    );
  });
});

describe('every whole-bucket delete in the CLI is gated', () => {
  // A file that deletes a bucket must prove it may: the asset bucket by its ownership check, a
  // state bucket by holding only cdkd's objects.
  const GATES: Record<string, RegExp> = {
    'src/cli/commands/bootstrap-destroy.ts': /assertStateBucketHoldsOnlyCdkdObjects\([\s\S]*assertAssetStorageOwned\(|assertAssetStorageOwned\([\s\S]*assertStateBucketHoldsOnlyCdkdObjects\(/,
    'src/cli/commands/state-migrate.ts': /assertStateBucketHoldsOnlyCdkdObjects\(/,
  };

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
  }

  it('the files sending DeleteBucketCommand are exactly the gated ones', () => {
    const root = join(__dirname, '../../..');
    const found = walk(join(root, 'src'))
      .filter((f) => /new DeleteBucketCommand\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f));
    expect(found.length).toBeGreaterThan(0);
    const providers = found.filter((f) => f.startsWith('src/provisioning/'));
    expect(found.filter((f) => !providers.includes(f)).sort()).toEqual(Object.keys(GATES).sort());
    for (const [file, gate] of Object.entries(GATES)) {
      expect(readFileSync(join(root, file), 'utf8'), file).toMatch(gate);
    }
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});
