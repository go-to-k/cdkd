/**
 * go-to-k/cdkd#7831 review: a credential re-exported through a middle stack.
 * A exports its key (marked, judged from A's record); B's Output re-exports
 * `!ImportValue` of it, which B's own record does not hold, so the judge of
 * B's record alone left B's entry UNMARKED and C's `--verbose` lines over
 * `!ImportValue` of B's export printed A's key. B's outputs pass records the
 * marked import into its print-only bag, and the index write judges B's exports
 * against those needles too. Driven through a REAL `ExportIndexStore` (an
 * in-memory S3), from A's write to C's resolution.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
import { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const l = {
    debug: debugSpy,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  };
  return { getLogger: () => l };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCY7831CHAIN';
const REGION = 'us-east-1';

/** A: an access key, its secret exported. */
const stateA = {
  version: 18,
  stackName: 'A',
  region: REGION,
  resources: {
    Key: {
      physicalId: 'AKIACHAIN7831',
      resourceType: 'AWS::IAM::AccessKey',
      properties: {},
      attributes: { SecretAccessKey: KEY },
    },
  },
  outputs: { K: KEY },
  exportNames: ['K'],
  lastModified: 1,
};

/** B: holds no credential of its own; re-exports A's. */
const stateB = {
  version: 18,
  stackName: 'B',
  region: REGION,
  resources: {},
  outputs: { K2: KEY },
  exportNames: ['K2'],
  lastModified: 1,
};

/** An S3 holding one object (the index), with ETags. */
function memoryS3(): S3Client {
  let body: string | undefined;
  let n = 0;
  return {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: { Body?: string } }) => {
      if (cmd.constructor.name === 'GetObjectCommand') {
        if (body === undefined) throw Object.assign(new Error('none'), { name: 'NoSuchKey' });
        const b = body;
        return { Body: { transformToString: async () => b }, ETag: `"e${n}"` };
      }
      if (cmd.constructor.name === 'PutObjectCommand') {
        body = String(cmd.input.Body);
        n += 1;
        return { ETag: `"e${n}"` };
      }
      throw new Error(`unexpected ${cmd.constructor.name}`);
    }),
    destroy: vi.fn(),
  } as unknown as S3Client;
}

/** No record is readable: only the index's marker can mask anything. */
function emptyBackend(): S3StateBackend {
  return {
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async () => null),
  } as unknown as S3StateBackend;
}

function context(stackName: string, extra: Partial<ResolverContext>): ResolverContext {
  return {
    template: { Resources: {} } as unknown as CloudFormationTemplate,
    resources: {},
    parameters: {},
    stackName,
    stateBackend: emptyBackend(),
    recordedSecretValues: new Map(),
    recordedImports: [],
    secretNameNeedles: () => undefined,
    ...extra,
  };
}

async function chain(
  propagate: boolean,
  consumer: Partial<ResolverContext> = { skipDynamicReferences: true }
): Promise<{ entry: unknown; joinLine: string | undefined }> {
  const store = new ExportIndexStore(memoryS3(), 'b', 'cdkd', REGION, emptyBackend());
  // A's deploy writes its export, marked from A's record.
  await store.updateForStack('A', REGION, { K: KEY }, stateA);
  // B's outputs pass resolves its Output `!ImportValue K` with a print-only bag.
  const printing = new Map<string, string>();
  const resolver = new IntrinsicFunctionResolver(REGION);
  const k2 = await resolver.resolve(
    { 'Fn::ImportValue': 'K' },
    context('B', { exportIndex: store, printingSecrets: printing })
  );
  expect(k2).toBe(KEY);
  // B's deploy writes its export, handed the pass's imported credentials.
  await store.updateForStack(
    'B',
    REGION,
    { K2: k2 },
    stateB,
    propagate ? [...(logOnlyValuesOf.get(printing) ?? [])] : []
  );
  // C's comparison pass (reads no producer state) composes B's export.
  debugSpy.mockClear();
  await resolver.resolve(
    { 'Fn::Join': ['', ['prefix-', { 'Fn::ImportValue': 'K2' }]] },
    context('C', { exportIndex: store, ...consumer })
  );
  const joinLine = debugSpy.mock.calls
    .map((c) => String(c[0]))
    .find((l) => l.startsWith('Resolved Fn::Join:'));
  return { entry: await store.lookup('K2'), joinLine };
}

describe('a credential re-exported through a middle stack (go-to-k/cdkd#7831 review)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('marks the re-export, so the last consumer masks it', async () => {
    const { entry, joinLine } = await chain(true);
    expect(entry).toEqual({ value: KEY, producerStack: 'B', producerRegion: REGION, credential: true });
    expect(joinLine).toBe('Resolved Fn::Join: prefix-***');
  });

  it('control: without the imported credentials B\'s own record leaves it unmarked and C prints it', async () => {
    const { entry, joinLine } = await chain(false);
    expect(entry).toEqual({ value: KEY, producerStack: 'B', producerRegion: REGION });
    expect(joinLine).toBe(`Resolved Fn::Join: prefix-${KEY}`);
  });

  it('a `cdkd diff` of C masks it too: the marker records into the diff\'s sink (#7409)', async () => {
    const sink = new Map<string, string>();
    const { joinLine } = await chain(true, {
      skipDynamicReferences: true,
      producerCredentialSink: sink,
    });
    expect(joinLine).toBe('Resolved Fn::Join: prefix-***');
    expect([...(logOnlyValuesOf.get(sink) ?? [])]).toEqual([KEY]);
  });
});
