/**
 * go-to-k/cdkd#9202: the index removal a command uses covers every region's index file, and
 * `cdkd state orphan` drops a stack's entries with its record, or after it is gone.
 */
import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { JournalS3 } from '../state/_journal-s3.js';

const lines = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: (m: string) => lines.info.push(m),
    warn: (m: string) => lines.warn.push(m),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});
vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'b'),
}));
vi.mock('../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn(async () => undefined) }));
const client = vi.hoisted(() => ({ s3: undefined as unknown }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: client.s3, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
}));

const { createStateCommand } = await import('../../../src/cli/commands/state.js');

const indexKey = (region: string): string => `cdkd/_index/${region}/exports.json`;
const entry = (producerStack: string, producerRegion: string) => ({ value: 'v', producerStack, producerRegion });

let s3: JournalS3;
let denied: (command: { constructor: { name: string }; input: { Key?: string; Prefix?: string } }) => boolean;
const seed = (key: string, body: unknown): void => {
  s3.objects.set(key, { body: JSON.stringify(body), etag: 900, lastModified: 1 });
};
const seedIndex = (region: string, exports: Record<string, unknown>): void =>
  seed(indexKey(region), { indexVersion: 1, region, exports, lastModified: 1 });
const seedRecord = (stackName: string, region: string): void =>
  seed(`cdkd/${stackName}/${region}/state.json`, {
    version: 19,
    stackName,
    region,
    resources: {},
    outputs: { E: 'v' },
    exportNames: ['E'],
    lastModified: 1,
  });
const names = (region: string): string[] =>
  Object.keys((JSON.parse(s3.body(indexKey(region))!) as { exports: object }).exports).sort();
const orphan = async (...args: string[]): Promise<void> => {
  const command = createStateCommand();
  command.exitOverride();
  await command.parseAsync(['orphan', ...args, '--yes'], { from: 'user' });
};

const savedRegion = process.env['AWS_REGION'];
beforeEach(() => {
  process.env['AWS_REGION'] = 'us-east-1';
  lines.info.length = 0;
  lines.warn.length = 0;
  denied = () => false;
  s3 = new JournalS3(() => undefined);
  const inner = s3.clientFor({ id: 'p', dead: false, deletesFailed: 0 });
  client.s3 = {
    config: inner.config,
    destroy: () => undefined,
    send: async (command: never) => {
      if (denied(command)) throw Object.assign(new Error('Access Denied'), { name: 'AccessDenied' });
      return (inner.send as (c: unknown) => Promise<unknown>)(command);
    },
  } as unknown as S3Client;
});
afterEach(() => {
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

describe('cdkd state orphan and the exports index', () => {
  it("drops the stack's entries from every region's index file, and no other stack's", async () => {
    seedRecord('Prod', 'us-east-1');
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1'), b: entry('Other', 'us-east-1') });
    seedIndex('eu-west-1', { a: entry('Prod', 'us-east-1'), c: entry('Prod2', 'eu-west-1') });
    await orphan('Prod');
    expect(s3.body('cdkd/Prod/us-east-1/state.json')).toBeUndefined();
    expect(names('us-east-1')).toEqual(['b']);
    expect(names('eu-west-1')).toEqual(['c']);
    expect(lines.warn.filter((m) => m.includes('exports'))).toEqual([]);
  });

  it('with --stack-region, keeps the entries of the same-named stack in another region', async () => {
    seedRecord('Prod', 'us-east-1');
    seedRecord('Prod', 'eu-west-1');
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1'), b: entry('Prod', 'eu-west-1') });
    await orphan('Prod', '--stack-region', 'us-east-1');
    expect(names('us-east-1')).toEqual(['b']);
  });

  it('drops the entries of a region-less legacy record', async () => {
    seed('cdkd/Prod/state.json', { version: 1, stackName: 'Prod', resources: {}, outputs: {}, lastModified: 1 });
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1'), b: entry('Other', 'us-east-1') });
    await orphan('Prod');
    expect(s3.body('cdkd/Prod/state.json')).toBeUndefined();
    expect(names('us-east-1')).toEqual(['b']);
  });

  it('drops, and says so, what a stack with no record left behind', async () => {
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1'), b: entry('Other', 'us-east-1') });
    await orphan('Prod');
    expect(names('us-east-1')).toEqual(['b']);
    expect(lines.info.join('\n')).toContain('Removed 1 leftover export(s) of');
    expect(lines.info.join('\n')).not.toContain('No state found');
  });

  it('drops a leftover of a region with no record while another region has one', async () => {
    seedRecord('Prod', 'eu-west-1');
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1'), b: entry('Prod', 'eu-west-1') });
    await orphan('Prod', '--stack-region', 'us-east-1');
    expect(names('us-east-1')).toEqual(['b']);
    expect(s3.body('cdkd/Prod/eu-west-1/state.json')).toBeDefined();
  });

  it('drops the entries of nested children with no record of their own, and only those', async () => {
    seedRecord('Prod~Live', 'us-east-1');
    const all = {
      a: entry('Prod~Gone', 'us-east-1'),
      b: entry('Prod~Gone~Deep', 'us-east-1'),
      c: entry('Prod~Live', 'us-east-1'),
      d: entry('Prod~Live', 'eu-west-1'),
      e: entry('Prod2~Gone', 'us-east-1'),
    };
    seedIndex('us-east-1', all);
    await orphan('Prod');
    expect(names('us-east-1')).toEqual(['c', 'e']);

    seedIndex('us-east-1', all);
    seedRecord('Prod', 'us-east-1');
    await orphan('Prod');
    expect(names('us-east-1')).toEqual(['c', 'd', 'e']);
  });

  it('keeps the entries of a nested child whose record names no region', async () => {
    seed('cdkd/Prod~Live/state.json', { version: 1, stackName: 'Prod~Live', resources: {}, outputs: {}, lastModified: 1 });
    seedIndex('us-east-1', { a: entry('Prod~Live', 'us-east-1'), b: entry('Prod~Gone', 'us-east-1') });
    await orphan('Prod');
    expect(names('us-east-1')).toEqual(['a']);
  });

  it('drops the entries of nested children after the record when the pass before it fails', async () => {
    seedRecord('Prod', 'us-east-1');
    seedIndex('us-east-1', { a: entry('Prod~Gone', 'us-east-1'), b: entry('Other', 'us-east-1') });
    let failed = false;
    denied = (c) =>
      !failed && c.constructor.name === 'PutObjectCommand' && c.input.Key === indexKey('us-east-1') && (failed = true);
    await orphan('Prod');
    expect(failed).toBe(true);
    expect(names('us-east-1')).toEqual(['b']);
  });

  it('when the listing fails once, the pass after the record drops the entries without a warning', async () => {
    seedRecord('Prod', 'us-east-1');
    seedIndex('us-east-1', { a: entry('Prod', 'us-east-1') });
    seedIndex('eu-west-1', { a: entry('Prod', 'us-east-1') });
    let failed = false;
    denied = (c) => {
      if (failed || c.constructor.name !== 'ListObjectsV2Command' || !String(c.input.Prefix).includes('/_index/')) return false;
      return (failed = true);
    };
    await orphan('Prod');
    expect(failed).toBe(true);
    expect(names('us-east-1')).toEqual([]);
    expect(names('eu-west-1')).toEqual([]);
    expect(lines.warn.filter((m) => m.toLowerCase().includes('exports'))).toEqual([]);
  });

  it('says there is nothing when there is nothing, and creates no index file', async () => {
    await orphan('Prod');
    expect(lines.info.join('\n')).toContain('No state found');
    expect([...s3.objects.keys()]).toEqual([]);
  });

  for (const [what, refuse] of [
    ['a file cannot be written', (c) => c.constructor.name === 'PutObjectCommand' && String(c.input.Key).includes('/_index/')],
    ['the files cannot be listed', (c) => c.constructor.name === 'ListObjectsV2Command' && String(c.input.Prefix).includes('/_index/')],
  ] as Array<[string, typeof denied]>) {
    it(`when ${what}, removes the record and names the rerun that drops the entries`, async () => {
      seedRecord('Prod', 'us-east-1');
      seedIndex('us-east-1', { a: entry('Prod', 'us-east-1') });
      seedIndex('eu-west-1', { a: entry('Prod', 'us-east-1') });
      denied = refuse;
      await orphan('Prod');
      expect(s3.body('cdkd/Prod/us-east-1/state.json')).toBeUndefined();
      const said = lines.warn.filter((m) => m.toLowerCase().includes('exports'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(
        "Remove them with: cdkd state orphan Prod --stack-region us-east-1 --state-bucket b"
      );
      denied = () => false;
      await orphan('Prod', '--stack-region', 'us-east-1');
      expect(names('us-east-1')).toEqual([]);
      expect(names('eu-west-1')).toEqual([]);
    });
  }
});
