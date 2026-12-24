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

async function destroy(stuck: boolean) {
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
  sent.length = 0;
  const { state } = (await stateBackend.getState('Prod', REGION))!;
  return runDestroyForStack('Prod', state, {
    stateBackend,
    lockManager: { acquireLock: vi.fn(async () => true), releaseLock: vi.fn(async () => undefined) } as never,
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
    refuse = (c) => c.constructor.name === 'PutObjectCommand' && c.input.Key === RECORD;
    await destroy(true);
    expect((JSON.parse(s3.body(RECORD)!) as { outputs: object }).outputs).toEqual({ E: 'v' });
    expect(names(REGION)).toEqual(['E', 'O']);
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
