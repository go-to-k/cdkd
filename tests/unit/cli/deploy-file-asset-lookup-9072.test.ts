import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

type Call = { op: string; key?: string; input: Record<string, unknown> };
const aws = vi.hoisted(() => ({
  calls: [] as { op: string; key?: string; input: Record<string, unknown> }[],
  aborted: [] as (string | undefined)[],
  answer: (_call: { op: string; key?: string }): Promise<unknown> => Promise.resolve({}),
}));

vi.mock('@aws-sdk/client-s3', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  S3Client: vi.fn(() => ({
    send: (command: { constructor: { name: string }; input: Record<string, unknown> }, opts?: { abortSignal?: AbortSignal }) => {
      const call: Call = {
        op: command.constructor.name.replace('Command', ''),
        key: command.input['Key'] as string,
        input: command.input,
      };
      aws.calls.push(call);
      return new Promise((resolve, reject) => {
        opts?.abortSignal?.addEventListener('abort', () => {
          aws.aborted.push(call.key);
          reject(new Error('aborted'));
        });
        aws.answer(call).then(resolve, reject);
      });
    },
    destroy: vi.fn(),
  })),
}));
vi.mock('@aws-sdk/client-ecr', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ECRClient: vi.fn(() => ({ send: async () => ({}), destroy: vi.fn() })),
}));

import { AssetPublisher } from '../../../src/assets/asset-publisher.js';
import { AssetModeResolver } from '../../../src/assets/asset-storage.js';
import { usedAssetLedgerOf } from '../../../src/assets/used-assets.js';
import { addStacksToWorkGraph } from '../../../src/cli/commands/deploy/work-graph.js';
import { WorkGraph } from '../../../src/deployment/work-graph.js';

const ACCOUNT = '111122223333';
const REGION = 'us-east-1';
const BUCKET = `cdkd-assets-${ACCOUNT}-${REGION}`;
const notFound = (): Error =>
  Object.assign(new Error('nope'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
const deferred = (): { promise: Promise<unknown>; resolve: () => void; reject: (e: Error) => void } => {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<unknown>((ok, no) => {
    resolve = () => ok({});
    reject = no;
  });
  return { promise, resolve, reject };
};

let dir: string;
const publishers: AssetPublisher[] = [];
let stacks: { stackName: string; assetManifestPath: string; template: object }[];

/** Each stack names its file assets; `other` names one in a bucket cdkd does not manage. */
function app(assets: Record<string, string[]>, other: string[] = []): void {
  stacks = Object.entries(assets).map(([stackName, hashes]) => {
    const files = Object.fromEntries(
      hashes.map((hash) => {
        mkdirSync(join(dir, `asset.${hash}`), { recursive: true });
        writeFileSync(join(dir, `asset.${hash}`, 'index.js'), hash);
        const bucketName = other.includes(hash)
          ? 'my-own-bucket'
          : 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}';
        return [
          hash,
          {
            displayName: hash,
            source: { path: `asset.${hash}`, packaging: 'zip' },
            destinations: { d: { bucketName, objectKey: `${hash}.zip` } },
          },
        ];
      })
    );
    const assetManifestPath = join(dir, `${stackName}.assets.json`);
    writeFileSync(assetManifestPath, JSON.stringify({ version: '1', files }));
    return { stackName, assetManifestPath, template: { Resources: {} } };
  });
}

function build(options: Record<string, unknown> = {}, marker = true) {
  const publisher = new AssetPublisher();
  publishers.push(publisher);
  const graph = new WorkGraph();
  const backend = {
    getRawObject: async () =>
      marker
        ? JSON.stringify({ assetBucket: BUCKET, containerRepo: `cdkd-container-assets-${ACCOUNT}-${REGION}`, assetSupportVersion: 1 })
        : null,
  };
  const done = addStacksToWorkGraph({
    targetStacks: stacks,
    graphKey: (s: { stackName: string }) => s.stackName,
    stackRegions: new Map(stacks.map((s) => [s, REGION])),
    baseRegion: REGION,
    assetModeResolver: new AssetModeResolver(backend as never, ACCOUNT),
    rawNamedRegion: undefined,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    accountId: ACCOUNT,
    stackRedirects: new Map(),
    options: { skipAssets: false, assetPublishConcurrency: 8, ...options },
    assetPublisher: publisher,
    workGraph: graph,
    dependencyStacks: () => new Set(),
    inferredCrossStackDeps: new Map(),
  } as never);
  const publish = (): Promise<unknown> =>
    graph.execute({ 'asset-build': 1, 'asset-publish': 1, stack: 1 }, async (node) => {
      if (node.type === 'asset-publish') await publisher.executeNode(node);
    });
  return { done, publish };
}
const ops = (op: string): string[] => aws.calls.filter((c) => c.op === op).map((c) => c.key ?? '');
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-9072-'));
  aws.calls.length = 0;
  aws.aborted.length = 0;
  aws.answer = async () => ({});
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('file assets are looked up while the asset storage is verified (issue #9072)', () => {
  it('asks for every stack before the bucket check answers, once per object', async () => {
    app({ A: ['a1', 'shared'], B: ['b1', 'shared'] });
    const bucket = deferred();
    aws.answer = (c) => (c.op === 'HeadBucket' ? bucket.promise : Promise.resolve({}));
    const { done, publish } = build();
    await vi.waitFor(() => expect(ops('HeadObject')).toEqual(['a1.zip', 'shared.zip', 'b1.zip']));
    for (const c of aws.calls.filter((c) => c.op === 'HeadObject')) {
      expect(c.input).toMatchObject({ Bucket: BUCKET, ExpectedBucketOwner: ACCOUNT });
    }
    bucket.resolve();
    await done;
    await publish();
    expect(ops('HeadObject')).toHaveLength(3);
    expect(ops('PutObject')).toEqual([]);
  });

  it('uploads nothing, and stops asking, when the bucket check refuses', async () => {
    app({ A: ['a1', 'a2'] });
    const bucket = deferred();
    aws.answer = (c) => (c.op === 'HeadBucket' ? bucket.promise : deferred().promise);
    const { done } = build({ assetPublishConcurrency: 1 });
    await vi.waitFor(() => expect(ops('HeadObject')).toEqual(['a1.zip']));
    bucket.reject(notFound());
    await expect(done).rejects.toThrow(/is missing/);
    await flush();
    expect(aws.aborted).toContain('a1.zip');
    expect(ops('HeadObject')).toEqual(['a1.zip']);
    expect(ops('PutObject')).toEqual([]);
  });

  it('uploads an absent asset without asking again, and once when two stacks share it', async () => {
    app({ A: ['shared'], B: ['shared'] });
    let uploaded = false;
    aws.answer = async (c) => {
      if (c.op === 'PutObject') uploaded = true;
      if (c.op === 'HeadObject' && !uploaded) throw notFound();
      return {};
    };
    const { done, publish } = build();
    await done;
    await publish();
    expect(ops('PutObject')).toEqual(['shared.zip']);
    expect(ops('HeadObject')).toEqual(['shared.zip', 'shared.zip']);
  });

  it('asks again, and reports the failure, when the early lookup failed', async () => {
    app({ A: ['a1'] });
    aws.answer = async (c) => {
      if (c.op === 'HeadObject') throw Object.assign(new Error('Denied'), { name: 'Forbidden' });
      return {};
    };
    const { done, publish } = build();
    await done;
    await expect(publish()).rejects.toThrow(/Failed to check S3 object/);
    expect(ops('HeadObject')).toHaveLength(2);
  });

  it('starts the used-asset ledger of every stack before the first lookup', async () => {
    app({ A: ['a1'], B: ['b1'] });
    const missing: string[] = [];
    aws.answer = async (c) => {
      const owner = stacks.find((s) => c.key === `${s.stackName.toLowerCase()}1.zip`);
      if (owner && usedAssetLedgerOf(owner) === undefined) missing.push(owner.stackName);
      return {};
    };
    const { done } = build();
    await done;
    expect(ops('HeadObject')).toEqual(['a1.zip', 'b1.zip']);
    expect(missing).toEqual([]);
  });

  it.each(['before', 'after'])('covers a legacy-synthesizer stack sharing an asset, %s it', async (order) => {
    app({ A: ['a1'] });
    const legacy = {
      stackName: 'L',
      template: {
        Parameters: { B: { Type: 'String' }, K: { Type: 'String' }, H: { Type: 'String' } },
        Resources: {},
      },
      legacyAssets: {
        assemblyDir: dir,
        entries: [
          {
            packaging: 'zip',
            id: 'a1',
            path: 'asset.a1',
            sourceHash: 'a1',
            s3BucketParameter: 'B',
            s3KeyParameter: 'K',
            artifactHashParameter: 'H',
          },
        ],
      },
    };
    if (order === 'before') stacks.unshift(legacy as never);
    else stacks.push(legacy as never);
    const bucket = deferred();
    let covered: boolean | undefined;
    aws.answer = async (c) => {
      if (c.op === 'HeadObject') covered ??= usedAssetLedgerOf(legacy) !== undefined;
      return c.op === 'HeadBucket' ? bucket.promise : {};
    };
    const { done, publish } = build();
    await vi.waitFor(() => expect(ops('HeadObject')).toEqual(['a1.zip']));
    expect(covered).toBe(true);
    bucket.resolve();
    await done;
    await publish();
    expect(ops('HeadObject')).toEqual(['a1.zip']);
  });

  it('leaves a bucket cdkd does not manage to the publisher', async () => {
    app({ A: ['a1', 'mine'] }, ['mine']);
    const { done, publish } = build();
    await done;
    expect(ops('HeadObject')).toEqual(['a1.zip']);
    await publish();
    expect(ops('HeadObject')).toEqual(['a1.zip', 'mine.zip']);
  });

  it.each([
    ['--skip-assets', { skipAssets: true }, true],
    ['no cdkd asset storage', {}, false],
  ])('sends no lookup of its own with %s', async (_name, options, marker) => {
    app({ A: ['a1'] });
    await build(options, marker).done;
    await flush();
    expect(ops('HeadObject')).toEqual([]);
  });

  it('never has more lookups open than the publish concurrency', async () => {
    app({ A: ['a1', 'a2', 'a3', 'a4', 'a5'] });
    let open = 0;
    let most = 0;
    aws.answer = async (c) => {
      if (c.op !== 'HeadObject') return {};
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 5));
      open -= 1;
      return {};
    };
    const { done, publish } = build({ assetPublishConcurrency: 2 });
    await done;
    await vi.waitFor(() => expect(ops('HeadObject')).toHaveLength(5));
    await flush();
    await publish();
    expect(most).toBe(2);
    expect(ops('HeadObject')).toHaveLength(5);
  });

  it('does not hold up a publish behind a queue of lookups', async () => {
    app({ A: ['a1', 'a2', 'a3'] });
    const slow = deferred();
    aws.answer = (c) =>
      c.key === 'a1.zip' && ops('HeadObject').length === 1 ? slow.promise : Promise.resolve({});
    const { done } = build({ assetPublishConcurrency: 1 });
    await done;
    const publisher = publishers.at(-1)!;
    const node = (hash: string) => ({
      data: {
        kind: 'file',
        hash,
        asset: {
          displayName: hash,
          source: { path: `asset.${hash}`, packaging: 'zip' },
          destinations: { d: { bucketName: BUCKET, objectKey: `${hash}.zip` } },
        },
        cdkOutputDir: dir,
        assetOutdir: dir,
        accountId: ACCOUNT,
        region: REGION,
      },
    });
    await publisher.executeNode(node('a2') as never);
    expect(ops('HeadObject')).toEqual(['a1.zip', 'a2.zip']);
    slow.resolve();
    await flush();
    // The queue goes on without the one the publisher took.
    expect(ops('HeadObject')).toEqual(['a1.zip', 'a2.zip', 'a3.zip']);
  });

  it('asks again for a stack of another region, whose ledger does not cover the object', async () => {
    app({ A: ['a1'] });
    await build().done;
    const asset = {
      displayName: 'a1',
      source: { path: 'asset.a1', packaging: 'zip' },
      destinations: { d: { bucketName: BUCKET, objectKey: 'a1.zip', region: REGION } },
    };
    await publishers.at(-1)!.executeNode({
      data: { kind: 'file', hash: 'a1', asset, cdkOutputDir: dir, assetOutdir: dir, accountId: ACCOUNT, region: 'us-west-2' },
    } as never);
    expect(ops('HeadObject')).toEqual(['a1.zip', 'a1.zip']);
  });

  it('drops an early "absent" once another region\'s stack uploaded the object', async () => {
    app({ A: ['a1'] });
    let uploaded = false;
    aws.answer = async (c) => {
      if (c.op === 'PutObject') uploaded = true;
      if (c.op === 'HeadObject' && !uploaded) throw notFound();
      return {};
    };
    const { done, publish } = build();
    await done;
    const asset = {
      displayName: 'a1',
      source: { path: 'asset.a1', packaging: 'zip' },
      destinations: { d: { bucketName: BUCKET, objectKey: 'a1.zip', region: REGION } },
    };
    await publishers.at(-1)!.executeNode({
      data: { kind: 'file', hash: 'a1', asset, cdkOutputDir: dir, assetOutdir: dir, accountId: ACCOUNT, region: 'us-west-2' },
    } as never);
    await publish();
    expect(ops('PutObject')).toEqual(['a1.zip']);
  });

  it('reports a later malformed manifest at its own turn, and stops the lookups', async () => {
    app({ A: ['a1'], B: ['b1'] });
    writeFileSync(stacks[1]!.assetManifestPath, '{');
    aws.answer = (c) => (c.op === 'HeadObject' ? deferred().promise : Promise.resolve({}));
    await expect(build().done).rejects.toThrow(/B\.assets\.json/);
    expect(aws.aborted).toEqual(['a1.zip']);
  });
});
