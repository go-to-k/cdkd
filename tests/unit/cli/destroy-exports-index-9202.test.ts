/**
 * go-to-k/cdkd#9202: what `cdkd destroy` does to the exports index, over the real runner, state
 * backend and index store on an in-memory S3: the S3 calls of a clean one, and the entries of one
 * that keeps its record.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { JournalS3 } from '../state/_journal-s3.js';

const warnings = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (m: string) => warnings.push(m),
    error: vi.fn(),
    setLevel: vi.fn(),
    getLevel: () => 'info',
    child: () => l,
  });
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({ start: vi.fn(), stop: vi.fn(), addTask: vi.fn(), removeTask: vi.fn(), printAbove: (w: () => void) => w() }),
}));

const { runDestroyForStack } = await import('../../../src/cli/commands/destroy-runner.js');
const { commandExportIndex } = await import('../../../src/cli/export-index.js');
const { S3StateBackend } = await import('../../../src/state/s3-state-backend.js');

const { loadProviderClasses } = await import('../../../src/provisioning/register-providers.js');
await loadProviderClasses();

const REGION = 'us-east-1';
const RECORD = `cdkd/Prod/${REGION}/state.json`;
const indexKey = (region: string): string => `cdkd/_index/${region}/exports.json`;
const entry = (producerStack: string) => ({ value: 'v', producerStack, producerRegion: REGION });

type Sent = { constructor: { name: string }; input: { Key?: string; Prefix?: string; Body?: string } };
let s3: JournalS3;
let sent: string[];
let refuse: (command: Sent) => boolean;

const seed = (key: string, body: unknown): void => {
  s3.objects.set(key, { body: JSON.stringify(body), etag: 900, lastModified: 1 });
};
const names = (region: string): string[] =>
  Object.keys((JSON.parse(s3.body(indexKey(region))!) as { exports: object }).exports).sort();

beforeEach(() => {
  warnings.length = 0;
  sent = [];
  refuse = () => false;
  s3 = new JournalS3(() => undefined);
  seed(RECORD, {
    version: 19,
    stackName: 'Prod',
    region: REGION,
    resources: Object.fromEntries(
      ['Topic', 'Stuck'].map((id) => [
        id,
        { physicalId: id, resourceType: 'AWS::SNS::Topic', properties: {}, attributes: {}, dependencies: [] },
      ])
    ),
    outputs: { E: 'v' },
    exportNames: ['E'],
    lastModified: 1,
  });
  seed(indexKey(REGION), { indexVersion: 1, region: REGION, exports: { E: entry('Prod'), O: entry('Other') }, lastModified: 1 });
  seed(indexKey('eu-west-1'), { indexVersion: 1, region: 'eu-west-1', exports: { P: entry('Other') }, lastModified: 1 });
});

async function destroy(
  stuck: boolean,
  releaseLock = vi.fn(async () => undefined),
  adjust: (store: Awaited<ReturnType<typeof commandExportIndex>>) => void = () => undefined
) {
  const inner = s3.clientFor({ id: 'p', dead: false, deletesFailed: 0 });
  const client = {
    config: inner.config,
    destroy: () => undefined,
    send: async (command: Sent) => {
      const at = String(command.input.Key ?? command.input.Prefix ?? '');
      if (at.includes('/_index/')) sent.push(`${command.constructor.name.replace('Command', '')} ${at.split('/')[2]}`);
      if (refuse(command)) throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      return (inner.send as (c: unknown) => Promise<unknown>)(command);
    },
  } as unknown as S3Client;
  const stateBackend = new S3StateBackend(client, { bucket: 'b', prefix: 'cdkd' });
  const exportIndexStore = await commandExportIndex({
    effective: { region: REGION, source: 'flag' } as never,
    s3: client,
    bucket: 'b',
    prefix: 'cdkd',
    profile: undefined,
    stateBackend,
    logger: { debug: vi.fn(), warn: (m) => warnings.push(m) },
  });
  adjust(exportIndexStore);
  sent.length = 0;
  const { state } = (await stateBackend.getState('Prod', REGION))!;
  return runDestroyForStack('Prod', state, {
    stateBackend,
    lockManager: { acquireLock: vi.fn(async () => true), releaseLock } as never,
    providerRegistry: {
      getProviderFor: () => ({
        provider: {
          disableOuterRetry: true,
          delete: async (id: string) => {
            if (stuck && id === 'Stuck') throw new Error('still in use');
          },
        },
      }),
    } as never,
    exportIndexStore,
    baseAwsClients: {} as never,
    baseRegion: REGION,
    stateBucket: 'b',
    skipConfirmation: true,
  });
}

describe('cdkd destroy and the exports index', () => {
  it('a clean destroy rewrites only the files its exports can be written back to', async () => {
    const result = await destroy(false);
    expect(result.stateDeleted).toBe(true);
    expect(names(REGION)).toEqual(['O']);
    expect(names('eu-west-1')).toEqual(['P']);
    expect(sent.sort()).toEqual([
      'GetObject eu-west-1',
      'GetObject eu-west-1',
      'GetObject us-east-1',
      'GetObject us-east-1',
      'ListObjectsV2 ',
      'PutObject us-east-1',
      'PutObject us-east-1',
    ]);
    expect(warnings).toEqual([]);
  });

  it('a destroy that fails part-way empties the record and drops the entries', async () => {
    const result = await destroy(true);
    expect(result.errorCount).toBe(1);
    const kept = JSON.parse(s3.body(RECORD)!) as { resources: object; outputs: object };
    expect(Object.keys(kept.resources)).toEqual(['Stuck']);
    expect(kept.outputs).toEqual({});
    expect(names(REGION)).toEqual(['O']);
  });

  it('keeps the entries while the record still lists the outputs', async () => {
    // The destroyUnsettled save before the first delete keeps the outputs (go-to-k/cdkd#9194).
    let saves = 0;
    refuse = (c) => c.constructor.name === 'PutObjectCommand' && c.input.Key === RECORD && ++saves > 1;
    await destroy(true);
    expect(saves).toBeGreaterThan(1);
    expect((JSON.parse(s3.body(RECORD)!) as { outputs: object }).outputs).toEqual({ E: 'v' });
    expect(names(REGION)).toEqual(['E', 'O']);
  });

  it('a refused destroyUnsettled save refuses the destroy and changes nothing', async () => {
    refuse = (c) => c.constructor.name === 'PutObjectCommand' && c.input.Key === RECORD;
    const before = s3.body(RECORD);
    await expect(destroy(true)).rejects.toMatchObject({ code: 'DESTROY_UNSETTLED_MARKER_WRITE_FAILED' });
    expect(s3.body(RECORD)).toBe(before);
    expect(names(REGION)).toEqual(['E', 'O']);
  });

  it("writes again another region's file that held an entry, to refuse an import's write-back", async () => {
    seed(indexKey('eu-west-1'), { indexVersion: 1, region: 'eu-west-1', exports: { E: entry('Prod'), P: entry('Other') }, lastModified: 1 });
    await destroy(false);
    expect(names('eu-west-1')).toEqual(['P']);
    expect(sent.filter((c) => c.startsWith('Put')).sort()).toEqual([
      'PutObject eu-west-1',
      'PutObject eu-west-1',
      'PutObject us-east-1',
      'PutObject us-east-1',
    ]);
  });

  it('writes every file after a first pass that could not list them', async () => {
    let failed = false;
    refuse = (c) => !failed && c.constructor.name === 'ListObjectsV2Command' && String(c.input.Prefix).includes('/_index/') && (failed = true);
    const result = await destroy(false);
    expect([failed, result.stateDeleted]).toEqual([true, true]);
    expect(sent.filter((c) => c === 'PutObject eu-west-1')).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('drops the entries when only a save in between emptied the record', async () => {
    let saves = 0;
    let writes = 0;
    refuse = (c) =>
      c.constructor.name === 'PutObjectCommand' &&
      // The first save is the destroyUnsettled one (outputs kept), the second the emptying one.
      ((c.input.Key === RECORD && ++saves > 2) || (c.input.Key === indexKey(REGION) && ++writes === 1));
    await destroy(true);
    expect(saves).toBeGreaterThan(2);
    expect(writes).toBeGreaterThan(1);
    expect((JSON.parse(s3.body(RECORD)!) as { outputs: object }).outputs).toEqual({});
    expect(names(REGION)).toEqual(['O']);
  });

  it('releases the lock when dropping the entries of a kept record throws', async () => {
    const releaseLock = vi.fn(async () => undefined);
    let calls = 0;
    const result = await destroy(true, releaseLock, (store) => {
      const real = store.removeStack.bind(store);
      store.removeStack = async (...args) => {
        if (++calls > 1) throw new Error('broken');
        return real(...args);
      };
    });
    expect([calls, result.errorCount]).toEqual([2, 1]);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('says once that the entries stay when the index cannot be written, and names the way out', async () => {
    refuse = (c) => c.constructor.name === 'PutObjectCommand' && String(c.input.Key).includes('/_index/');
    await destroy(true);
    const said = warnings.filter((m) => m.toLowerCase().includes('exports'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('Re-run the destroy to remove them');
    expect(said[0]).not.toContain('state orphan');
  });
});
