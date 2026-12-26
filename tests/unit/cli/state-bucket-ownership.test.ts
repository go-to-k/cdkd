/**
 * Which objects in a state bucket cdkd wrote, and the gates built on it: a teardown that empties
 * the bucket, and a bootstrap that reconfigures an existing one.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import {
  ADOPT_EXISTING_STATE_BUCKET_FLAG,
  INCLUDE_FOREIGN_OBJECTS_FLAG,
  STATE_BUCKET_KEY_SHAPES,
  assertStateBucketHoldsOnlyCdkdObjects,
  foreignStateBucketKeys,
  isDefaultStateBucketName,
  listStateBucketKeys,
  stateBucketAdoptionBasis,
  stateBucketKeyShape,
  stateBucketTagWarning,
} from '../../../src/cli/commands/state-bucket-ownership.js';
import * as layout from '../../../src/state/state-key-layout.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import { getBootstrapMarkerKey } from '../../../src/assets/asset-storage/marker.js';
import { signalKeyFor } from '../../../src/provisioning/wait-condition-signal-store.js';
import { scrubbedExportIndexKey } from '../../../src/cli/commands/scrub/save-state.js';
import { reconcileExportIndexRegion } from '../../../src/cli/region-options.js';

const ACCOUNT = '123456789012';
const R = 'us-east-1';

/** One real key per shape, built by the writers' own builders, under the given prefix. */
function keysUnder(prefix: string): string[] {
  return [
    layout.stateKey(prefix, 'App', R),
    layout.rollbackJournalKey(prefix, 'App', R),
    layout.stackInstanceKey(prefix, 'App', R),
    layout.createTokenLedgerKey(prefix, 'App', R),
    layout.retainedKey(prefix, 'App', R),
    layout.lockKey(prefix, 'App', R),
    layout.deploymentEventsKey(prefix, 'App', R, '20261226T000000Z-ab12cd34'),
    layout.deploymentEventsIndexKey(prefix, 'App', R),
    layout.refactorMarkerKey(prefix),
    layout.exportIndexKey(prefix, R),
  ];
}

const ROOT_KEYS = [
  layout.registryMarkerKey('App', R),
  layout.gcMarkerKey(R),
  getBootstrapMarkerKey(R),
  getBootstrapMarkerKey('US-EAST-1'),
  'custom-resource-responses/cdkd-1-abc.json',
  signalKeyFor('Handle'),
  layout.migrateTmpKey('App', '1766700000000', 'json'),
];

describe('the key shapes come from the writers', () => {
  it('each class key method returns what the layout builds', () => {
    const backend = new S3StateBackend({} as never, { bucket: 'b', prefix: 'p' });
    const locks = new LockManager({} as never, { bucket: 'b', prefix: 'p' });
    expect(backend.getStateKey('S', R)).toBe(layout.stateKey('p', 'S', R));
    expect(backend.getLegacyStateKey('S')).toBe(layout.legacyStateKey('p', 'S'));
    expect(backend.rollbackJournalKey('S', R)).toBe(layout.rollbackJournalKey('p', 'S', R));
    expect(backend.getStackInstanceKey('S', R)).toBe(layout.stackInstanceKey('p', 'S', R));
    expect(backend.getCreateTokenLedgerKey('S', R)).toBe(layout.createTokenLedgerKey('p', 'S', R));
    expect(backend.getRetainedKey('S', R)).toBe(layout.retainedKey('p', 'S', R));
    expect(backend.refactorMarkerKey()).toBe(layout.refactorMarkerKey('p'));
    expect(backend.registryMarkerKey('S', R)).toBe(layout.registryMarkerKey('S', R));
    expect(locks.getLockKey('S', R)).toBe(layout.lockKey('p', 'S', R));
    expect(locks.getLockKey('S', undefined)).toBe(layout.lockKey('p', 'S', undefined));
  });

  /**
   * Every file that writes an object, and the shapes it writes into the state bucket (`null`:
   * not the state bucket, or keys it copies as they are). A new writer fails here until it is
   * mapped, and a mapped shape must exist.
   */
  const WRITERS: Record<string, string[] | null> = {
    'src/assets/asset-storage/ensure.ts': ['bootstrap marker'],
    'src/assets/file-asset-publisher.ts': null,
    'src/cli/commands/state-migrate.ts': null,
    'src/cli/upload-cfn-template.ts': ['migrate template'],
    'src/local/custom-resource-runtime.ts': ['custom-resource response'],
    'src/provisioning/providers/custom-resource/invoke-retry.ts': ['custom-resource response'],
    'src/provisioning/wait-condition-signal-store.ts': ['wait condition signal'],
    'src/state/deployment-events-store.ts': ['deployment events', 'deployment events index'],
    'src/state/export-index-store.ts': ['exports index'],
    'src/state/gc-marker.ts': ['gc marker'],
    'src/state/lock-manager/acquire.ts': ['lock'],
    'src/state/s3-state-backend/listing.ts': null,
    'src/state/s3-state-backend/markers.ts': ['retained', 'refactor marker', 'registry marker'],
    'src/state/s3-state-backend/rollback-journal.ts': ['rollback journal'],
    'src/state/s3-state-backend/sidecars.ts': ['stack instance', 'create tokens'],
    'src/state/s3-state-backend/state-record.ts': ['state'],
  };

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
  }
  const root = join(__dirname, '../../..');

  /** Every way a file can write an object: aliased or namespaced commands, multipart, lib-storage. */
  const WRITE_CONSTRUCTORS = [
    'PutObjectCommand',
    'CopyObjectCommand',
    'CreateMultipartUploadCommand',
    'UploadPartCommand',
    'Upload',
  ];
  const writesObjects = (source: string): boolean => {
    if (/\.putRawObject\(/.test(source)) return true;
    const names = [...WRITE_CONSTRUCTORS];
    for (const n of WRITE_CONSTRUCTORS) {
      for (const m of source.matchAll(new RegExp(`\\b${n}\\s+as\\s+(\\w+)`, 'g'))) names.push(m[1]!);
    }
    return names.some((n) => new RegExp(`new\\s+(?:\\w+\\.)?${n}\\(`).test(source));
  };

  it('the files that write objects are exactly the mapped ones, and every shape has a writer', () => {
    const writers = walk(join(root, 'src'))
      .filter((f) => writesObjects(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f))
      .sort();
    expect(writers.length).toBeGreaterThan(0);
    expect(writers).toEqual(Object.keys(WRITERS).sort());
    const names = new Set(STATE_BUCKET_KEY_SHAPES.map((s) => s.name));
    const written = new Set(Object.values(WRITERS).flatMap((v) => v ?? []));
    for (const name of written) expect(names, name).toContain(name);
    // The legacy layout is only read and deleted now; every other shape has a mapped writer.
    expect([...names].filter((n) => !written.has(n))).toEqual(['legacy state', 'legacy lock']);
  });

  it('the exports-index key the other readers build is the layout’s, byte for byte', async () => {
    expect(layout.exportIndexKey('team/', R)).toBe('team//_index/us-east-1/exports.json');
    expect(scrubbedExportIndexKey({ prefix: 'team/' } as never, R)).toBe(layout.exportIndexKey('team/', R));
    const probed: string[] = [];
    await reconcileExportIndexRegion({
      effective: { region: 'eu-west-1', source: 'profile' } as never,
      probe: {
        rawObjectExists: async (key: string) => {
          probed.push(key);
          return false;
        },
      } as never,
      statePrefix: 'team/',
      logger: { debug: vi.fn(), warn: vi.fn() },
    });
    expect(probed).toEqual([layout.exportIndexKey('team/', R)]);
  });

  it.each([['cdkd'], [''], ['team/'], ['team/cdkd'], ['sbo-team']])(
    "every shape's real key under prefix %j is cdkd's, and parses to that prefix",
    (prefix) => {
      const keys = [...keysUnder(prefix), ...ROOT_KEYS];
      expect(foreignStateBucketKeys(keys)).toEqual([]);
      for (const key of keysUnder(prefix)) expect(stateBucketKeyShape(key)?.prefix, key).toBe(prefix);
    }
  );
});

describe('foreignStateBucketKeys', () => {
  it('an empty --state-prefix (`/App/...`) and a trailing-slash one (`team//App/...`) are cdkd’s', () => {
    expect(foreignStateBucketKeys(['/App/us-east-1/state.json', '/App/old-layout.json'])).toEqual([]);
    expect(foreignStateBucketKeys(['team//App/us-east-1/lock.json', 'team//App/x.json'])).toEqual([]);
  });

  it('a prefix left with only deployment history (after state destroy) still proves its stack', () => {
    expect(
      foreignStateBucketKeys([
        'sbo-team/App/us-east-1/deployments/run-1.jsonl',
        'sbo-team/App/us-east-1/deployments/index.json',
        'sbo-team/App/earlier-layout.json',
      ])
    ).toEqual([]);
  });

  it('a prefix file (_index / _refactor) proves its prefix for a legacy stack file under it', () => {
    const keys = ['team/_index/us-east-1/exports.json', 'team/Old/state.json'];
    expect(foreignStateBucketKeys(keys)).toEqual([]);
    expect(foreignStateBucketKeys(['team/Old/state.json'])).toEqual(['team/Old/state.json']);
  });

  it('a planted stack file vouches for its own stack, never for the rest of its prefix', () => {
    const keys = ['team-data/x/us-east-1/lock.json', 'team-data/x/anything.bin', 'team-data/report.csv'];
    expect(foreignStateBucketKeys(keys)).toEqual(['team-data/report.csv']);
  });

  it('the legacy region-less file counts only under the default prefix or a proven one', () => {
    expect(foreignStateBucketKeys(['cdkd/App/state.json', 'cdkd/App/lock.json'])).toEqual([]);
    expect(foreignStateBucketKeys(['photos/2024/lock.json'])).toEqual(['photos/2024/lock.json']);
  });

  it('the --state-prefix the command was given is proven: legacy-only keys under it are cdkd’s', () => {
    const legacyOnly = ['team/App/state.json', 'team/App/lock.json', 'team/App/old.json'];
    expect(foreignStateBucketKeys(legacyOnly, 'team')).toEqual([]);
    expect(foreignStateBucketKeys(legacyOnly)).toEqual(legacyOnly);
    expect(foreignStateBucketKeys(legacyOnly, 'other')).toEqual(legacyOnly);
  });

  it('a stack file needs a region segment to prove anything (both polarities)', () => {
    expect(foreignStateBucketKeys(['t/App/us-east-1/state.json', 't/App/x'])).toEqual([]);
    expect(foreignStateBucketKeys(['t/App/notregion/state.json', 't/App/x'])).toEqual([
      't/App/notregion/state.json',
      't/App/x',
    ]);
  });

  it('only cdkd’s file names prove a stack (both polarities)', () => {
    expect(foreignStateBucketKeys(['t/App/us-east-1/retained.json', 't/App/x'])).toEqual([]);
    expect(foreignStateBucketKeys(['t/App/us-east-1/notes.json', 't/App/x'])).toEqual([
      't/App/us-east-1/notes.json',
      't/App/x',
    ]);
  });

  it('a root namespace owns only the key shapes cdkd writes there', () => {
    const foreign = [
      '_cdkd-gc/secret.tgz',
      '_cdkd-registry/us-east-1/nested/App.json',
      'cdkd-bootstrap/notes.txt',
      'custom-resource-responses/a/b.json',
      'wait-condition-signals/evil.txt',
      'cdkd-migrate-tmp/App/x',
    ];
    expect(foreignStateBucketKeys([...ROOT_KEYS, ...foreign])).toEqual(foreign);
  });

  it('the default prefix is no blanket: an unknown file directly under it is foreign', () => {
    expect(foreignStateBucketKeys(['cdkd/notes.txt', 'backups/db.dump', 'report.csv'])).toEqual([
      'cdkd/notes.txt',
      'backups/db.dump',
      'report.csv',
    ]);
  });

  it('counts every version: two versions of one foreign key are two entries', () => {
    expect(foreignStateBucketKeys(['a.txt', 'a.txt'])).toEqual(['a.txt', 'a.txt']);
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

/**
 * A versioned bucket listed page by page: each page is served for the markers it is asked for,
 * and the next markers are URL-encoded the way S3 returns them under `EncodingType: url`.
 */
function bucket(
  pages: { versions: string[]; markers?: string[] }[],
  tags: { Key: string; Value: string }[] | Error = []
) {
  const calls: string[] = [];
  const asked: { KeyMarker?: string; VersionIdMarker?: string }[] = [];
  const pageFor = (keyMarker?: string): number => (keyMarker === undefined ? 0 : Number(keyMarker.slice(5)));
  const send = vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, string> }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'GetBucketTaggingCommand') {
      if (tags instanceof Error) throw tags;
      if (tags.length === 0) throw Object.assign(new Error('x'), { name: 'NoSuchTagSet' });
      return { TagSet: tags };
    }
    if (name === 'ListObjectVersionsCommand') {
      // A marker that is never sent would loop forever: fail instead of hanging the worker.
      if (asked.length > pages.length + 1) throw new Error('too many listing calls: a marker was not followed');
      asked.push({
        ...(cmd.input['KeyMarker'] !== undefined && { KeyMarker: cmd.input['KeyMarker'] }),
        ...(cmd.input['VersionIdMarker'] !== undefined && { VersionIdMarker: cmd.input['VersionIdMarker'] }),
      });
      const i = pageFor(cmd.input['KeyMarker']);
      const p = pages[i] ?? { versions: [] };
      const more = i + 1 < pages.length;
      return {
        Versions: p.versions.map((Key) => ({ Key: encodeURIComponent(Key).replace(/%2F/g, '/'), VersionId: 'v' })),
        DeleteMarkers: (p.markers ?? []).map((Key) => ({ Key, VersionId: 'dm' })),
        IsTruncated: more,
        // The marker comes back URL-encoded: `page 1` must be decoded before it is sent again.
        ...(more && { NextKeyMarker: `page%20${i + 1}`, NextVersionIdMarker: `vid-${i + 1}` }),
      };
    }
    throw new Error(`unexpected ${name}`);
  });
  return { s3: { send }, calls, asked };
}

describe('listStateBucketKeys', () => {
  it('follows the markers it is given (decoded), decodes keys, and leaves out delete markers', async () => {
    const b = bucket([
      { versions: ['cdkd/App/us-east-1/state.json', 'my report.csv'], markers: ['gone.txt'] },
      { versions: ['cdkd/App/us-east-1/lock.json'] },
    ]);
    await expect(listStateBucketKeys(b.s3, 'b', ACCOUNT)).resolves.toEqual([
      'cdkd/App/us-east-1/state.json',
      'my report.csv',
      'cdkd/App/us-east-1/lock.json',
    ]);
    expect(b.asked).toEqual([{}, { KeyMarker: 'page 1', VersionIdMarker: 'vid-1' }]);
  });
});

describe('stateBucketAdoptionBasis (bootstrap --force / --state-kms-key-id on an existing bucket)', () => {
  const run = (b: ReturnType<typeof bucket>, name = 'team-state', adopt = false) =>
    stateBucketAdoptionBasis({ s3: b.s3, bucket: name, accountId: ACCOUNT, adopt, change: '--force' });

  it('the --state-prefix it is given proves a legacy-only stack, and the refusal names that flag', async () => {
    const b = () => bucket([{ versions: ['team/App/state.json'] }]);
    const err = (await run(b()).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('STATE_BUCKET_NOT_OWNED');
    expect(err.message).toContain('if team is your state prefix, re-run with --state-prefix team');
    await expect(
      stateBucketAdoptionBasis({
        s3: b().s3,
        bucket: 'team-state',
        accountId: ACCOUNT,
        adopt: false,
        change: '--force',
        statePrefix: 'team',
      })
    ).resolves.toBe('cdkd-objects-only');
  });

  it('a prefix the shell would split is named, and the flag gets a hole, never the raw value', async () => {
    const err = (await run(bucket([{ versions: ['my team/App/state.json', '/App/lock.json'] }])).catch(
      (e: unknown) => e
    )) as Error;
    expect(err.message).toContain(`if "my team" is your state prefix, re-run with --state-prefix '<prefix>'`);
    expect(err.message).not.toMatch(/--state-prefix my team/);
    expect(err.message).toContain("if the empty prefix is your state prefix, re-run with --state-prefix ''");
  });

  it('names no --state-prefix when no foreign key has the legacy layout', async () => {
    const err = (await run(bucket([{ versions: ['team/App/report.csv'] }])).catch(
      (e: unknown) => e
    )) as Error;
    expect(err.message).not.toContain('--state-prefix');
  });

  it('the default name is cdkd’s own and costs no call', async () => {
    const b = bucket([{ versions: ['report.csv'] }]);
    await expect(run(b, `cdkd-state-${ACCOUNT}`)).resolves.toBe('default-name');
    expect(b.calls).toEqual([]);
  });

  it('only the exact tag value proves cdkd tagged it (both polarities)', async () => {
    const tagged = bucket([{ versions: ['report.csv'] }], [{ Key: 'cdkd:state-bucket', Value: 'true' }]);
    await expect(run(tagged)).resolves.toBe('tagged');
    expect(tagged.calls).toEqual(['GetBucketTaggingCommand']);
    const other = bucket([{ versions: ['report.csv'] }], [{ Key: 'cdkd:state-bucket', Value: 'false' }]);
    await expect(run(other)).rejects.toMatchObject({ code: 'STATE_BUCKET_NOT_OWNED' });
  });

  it('an untagged bucket an earlier cdkd set up (only cdkd objects, or empty) is taken', async () => {
    await expect(run(bucket([{ versions: ['cdkd/App/us-east-1/state.json'] }]))).resolves.toBe(
      'cdkd-objects-only'
    );
    await expect(run(bucket([{ versions: [] }]))).resolves.toBe('cdkd-objects-only');
  });

  it('refuses a bucket holding objects cdkd did not write, with counts, keys, the command and the flag', async () => {
    const err = (await run(
      bucket([{ versions: ['cdkd/App/us-east-1/state.json', 'backups/a', 'backups/b', 'backups/a'] }])
    ).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('STATE_BUCKET_NOT_OWNED');
    expect(err.message).toMatch(/3 version\(s\) of 2 object\(s\)/);
    expect(err.message).toMatch(/backups\/ 3/);
    expect(err.message).toContain(ADOPT_EXISTING_STATE_BUCKET_FLAG);
    expect(err.message.trimEnd().split('\n').at(-1)).toMatch(
      /aws s3api list-object-versions --bucket team-state --prefix backups\//
    );
  });

  it('the flag adopts it', async () => {
    await expect(run(bucket([{ versions: ['report.csv'] }]), 'team-state', true)).resolves.toBe('flag');
  });

  it('a denied tag read leaves the content check to decide', async () => {
    const denied = Object.assign(new Error('d'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    await expect(run(bucket([{ versions: ['report.csv'] }], denied))).rejects.toMatchObject({
      code: 'STATE_BUCKET_NOT_OWNED',
    });
    await expect(run(bucket([{ versions: ['cdkd/App/us-east-1/lock.json'] }], denied))).resolves.toBe(
      'cdkd-objects-only'
    );
  });
});

describe('assertStateBucketHoldsOnlyCdkdObjects (a teardown that empties the bucket)', () => {
  const run = (b: ReturnType<typeof bucket>, includeForeign = false) =>
    assertStateBucketHoldsOnlyCdkdObjects({
      s3: b.s3,
      bucket: 'team-state',
      accountId: ACCOUNT,
      action: '--include-state-bucket',
      remedy: 'Remedy.',
      includeForeign,
    });

  it('names --state-prefix for each distinct legacy-shaped prefix, and none for other keys', async () => {
    const err = (await run(
      bucket([
        {
          versions: ['team/App/state.json', 'team/Other/lock.json', 'ops/Web/state.json', 'x/report.csv'],
        },
      ])
    ).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('STATE_BUCKET_HOLDS_FOREIGN_OBJECTS');
    const hints = err.message.split('\n').filter((l) => l.includes('re-run with --state-prefix'));
    expect(hints).toEqual([
      '  if ops is your state prefix, re-run with --state-prefix ops',
      '  if team is your state prefix, re-run with --state-prefix team',
    ]);
    const plain = (await run(bucket([{ versions: ['x/report.csv'] }])).catch(
      (e: unknown) => e
    )) as Error;
    expect(plain.message).not.toContain('--state-prefix');
  });

  it('refuses when any version, on any page, is not cdkd’s, and names the override', async () => {
    const err = (await run(
      bucket([{ versions: ['cdkd/App/us-east-1/lock.json'] }, { versions: ['old/report.csv'] }])
    ).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('STATE_BUCKET_HOLDS_FOREIGN_OBJECTS');
    expect(err.message).toMatch(/old\/ 1[\s\S]*Refusing --include-state-bucket[\s\S]*Remedy\./);
    expect(err.message).toContain(INCLUDE_FOREIGN_OBJECTS_FLAG);
  });

  it('a foreign key at the bucket root is listed by a whole-bucket command', async () => {
    const err = (await run(bucket([{ versions: ['report.csv'] }])).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/\(bucket root\) 1/);
    expect(err.message.trimEnd().split('\n').at(-1)).toMatch(
      /aws s3api list-object-versions --bucket team-state --query/
    );
  });

  it('delete markers are not data: a bucket of cdkd versions plus foreign delete markers passes', async () => {
    await expect(
      run(bucket([{ versions: ['cdkd/App/us-east-1/lock.json'], markers: ['report.csv'] }]))
    ).resolves.toBeTypeOf('function');
  });

  it('the page check refuses a key that appeared later, and proves nothing from it', async () => {
    const check = await run(bucket([{ versions: ['cdkd/App/us-east-1/lock.json'] }]));
    expect(() => check(['cdkd/App/us-east-1/state.json'])).not.toThrow();
    // A stack file planted mid-teardown would vouch for its stack's payload if the check learned.
    expect(() => check(['late/x/us-east-1/lock.json', 'late/x/payload.bin'])).toThrow(
      expect.objectContaining({
        code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS',
        message: expect.stringContaining('late/x/payload.bin'),
      })
    );
  });

  it('--include-foreign-objects passes, warns with the summary, and its page check allows all', async () => {
    const check = await run(bucket([{ versions: ['backups/a'] }]), true);
    expect(() => check(['anything'])).not.toThrow();
    expect(String(mockWarn.mock.calls[0]?.[0])).toMatch(/--include-foreign-objects: deleting 1 version/);
  });

  it('--include-foreign-objects still names a foreign object that appears while emptying', async () => {
    const check = await run(bucket([{ versions: ['backups/a'] }]), true);
    mockWarn.mockClear();
    check(['backups/a', 'cdkd/App/us-east-1/lock.json']);
    expect(mockWarn).not.toHaveBeenCalled();
    check(['late/upload.bin']);
    const warned = mockWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/appeared while emptying/);
    expect(warned).toContain('late/upload.bin');
  });

  it('the --state-prefix it is given proves legacy-only stacks under it', async () => {
    const b = () => bucket([{ versions: ['team/App/state.json'] }]);
    await expect(run(b())).rejects.toMatchObject({ code: 'STATE_BUCKET_HOLDS_FOREIGN_OBJECTS' });
    await expect(
      assertStateBucketHoldsOnlyCdkdObjects({
        s3: b().s3,
        bucket: 'team-state',
        accountId: ACCOUNT,
        action: '--include-state-bucket',
        remedy: 'Remedy.',
        statePrefix: 'team',
      })
    ).resolves.toBeTypeOf('function');
  });
});

describe('the tag-failure warning', () => {
  it('points at the run that tags an existing bucket', () => {
    expect(stateBucketTagWarning('b', 'denied')).toMatch(/cdkd bootstrap --force/);
  });
});

describe('every whole-bucket delete in the CLI is gated before it is sent', () => {
  const root = join(__dirname, '../../..');
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
    });
  }
  /** Code only: a comment naming a gate must not satisfy it. */
  const code = (file: string): string =>
    readFileSync(join(root, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  /** The local names `DeleteBucketCommand` is imported under. */
  const deleteBucketNames = (source: string): string[] => {
    const names = ['DeleteBucketCommand'];
    for (const m of source.matchAll(/DeleteBucketCommand\s+as\s+(\w+)/g)) names.push(m[1]!);
    return names;
  };
  const sendsDeleteBucket = (source: string): boolean =>
    deleteBucketNames(source).some((n) => new RegExp(`new\\s+(?:\\w+\\.)?${n}\\(`).test(source));

  it('the files sending DeleteBucketCommand (any alias) outside providers are exactly the gated ones', () => {
    const found = walk(join(root, 'src'))
      .map((f) => relative(root, f))
      .filter((f) => !f.startsWith('src/provisioning/') && sendsDeleteBucket(code(f)))
      .sort();
    expect(found).toEqual(['src/cli/commands/bootstrap-destroy.ts', 'src/cli/commands/state-migrate.ts']);
  });

  it('bootstrap --destroy runs both gates before either bucket is emptied', () => {
    const src = code('src/cli/commands/bootstrap-destroy.ts');
    const body = src.slice(src.indexOf('export async function bootstrapDestroyCommand'));
    const gates = [body.indexOf('assertAssetStorageOwned('), body.indexOf('assertStateBucketHoldsOnlyCdkdObjects(')];
    expect(gates.every((i) => i > 0)).toBe(true);
    const empties = [...body.matchAll(/emptyAndDeleteBucket\(/g)].map((m) => m.index!);
    expect(empties.length).toBe(2);
    for (const at of empties) expect(at).toBeGreaterThan(Math.max(...gates));
  });

  it('state migrate gates before it empties or deletes the source', () => {
    const src = code('src/cli/commands/state-migrate.ts');
    const body = src.slice(src.indexOf('async function stateMigrateCommand'));
    const gate = body.indexOf('assertStateBucketHoldsOnlyCdkdObjects(');
    expect(gate).toBeGreaterThan(0);
    expect(body.indexOf('emptyBucketAllVersions(')).toBeGreaterThan(gate);
    expect(body.indexOf('new DeleteBucketCommand(')).toBeGreaterThan(gate);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});
