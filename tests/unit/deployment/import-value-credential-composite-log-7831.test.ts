/**
 * go-to-k/cdkd#7831: a credential a PRODUCER exports (an Output whose value is
 * a credential `Fn::GetAtt`, here an AppSync `ApiKey`) reached a CONSUMER
 * through `Fn::ImportValue` / `Fn::GetStackOutput` with no needle in the
 * consumer's bag, so the consumer's `deploy --verbose` printed it inside every
 * `Fn::Sub` / `Fn::Join` composing it. The cross-stack read now records the
 * producer's credential as a LOG-ONLY needle of the consumer's log bag, judged
 * with no extra read: from a producer state the read holds (scan arm,
 * `Fn::GetStackOutput`, the re-resolution's own read) or from the exports
 * index entry's `credential` marker the producer's deploy writes. The resolved
 * value, and what the bag's map would persist, are unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const debugSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: debugSpy, info: infoSpy, warn: vi.fn(), error: vi.fn() }),
  }),
}));

const crossAccountRead = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/intrinsic-resolver/stack-state.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/deployment/intrinsic-resolver/stack-state.js')
  >()),
  getCrossAccountStackState: crossAccountRead,
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const API_KEY = 'da2-credential7831abcdefghijkl';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:visible-7831';

type Bag = Map<string, string>;

/** The producer's record: an AppSync ApiKey, its key exported, and a plain export beside it. */
function producerState(region = 'us-east-1'): Record<string, unknown> {
  return {
    version: 18,
    stackName: 'Producer',
    region,
    resources: {
      Key: {
        physicalId: 'apiid7831|da2-keyid7831',
        resourceType: 'AWS::AppSync::ApiKey',
        properties: {},
        attributes: { ApiKey: API_KEY },
      },
      Topic: {
        physicalId: TOPIC_ARN,
        resourceType: 'AWS::SNS::Topic',
        properties: {},
        attributes: {},
      },
    },
    outputs: { KeyExport: API_KEY, TopicExport: TOPIC_ARN },
    exportNames: ['KeyExport', 'TopicExport'],
    lastModified: 1,
  };
}

/** The producer's record lives in `producerRegion` only. */
function backend(producerRegion = 'us-east-1'): S3StateBackend {
  return {
    listStacks: vi.fn(async () => [{ stackName: 'Producer', region: producerRegion }]),
    getState: vi.fn(async (stackName: string, region: string) =>
      stackName === 'Producer' && region === producerRegion
        ? { state: producerState(producerRegion), etag: 'e' }
        : null
    ),
  } as unknown as S3StateBackend;
}

/** `marked: false` is an entry an older binary wrote, with no `credential` marker. */
function index(producerRegion = 'us-east-1', marked = true): ExportIndexStore {
  return {
    lookup: vi.fn(async (name: string) =>
      name === 'KeyExport' || name === 'TopicExport' || name === 'UserExport'
        ? {
            value:
              name === 'KeyExport' ? API_KEY : name === 'UserExport' ? `user:${API_KEY}` : TOPIC_ARN,
            producerStack: 'Producer',
            producerRegion,
            ...(name !== 'TopicExport' && marked && { credential: true }),
          }
        : undefined
    ),
    loadCount: 1,
    patchEntry: vi.fn(async () => true),
  } as unknown as ExportIndexStore;
}

function context(extra: Partial<ResolverContext> = {}): ResolverContext {
  return {
    template: { Resources: {} } as unknown as CloudFormationTemplate,
    resources: {},
    parameters: {},
    stackName: 'Consumer',
    stateBackend: backend(),
    recordedSecretValues: new Map(),
    recordedImports: [],
    // A deploy context always carries the callback.
    secretNameNeedles: () => undefined,
    ...extra,
  };
}

function lines(): string[] {
  return [...debugSpy.mock.calls, ...infoSpy.mock.calls].map((c) => String(c[0]));
}

function composite(fn: 'Fn::Sub' | 'Fn::Join', read: unknown): unknown {
  return fn === 'Fn::Join'
    ? { 'Fn::Join': ['', ['prefix-', read]] }
    : { 'Fn::Sub': ['prefix-${V}', { V: read }] };
}

const reads = (ctx: ResolverContext): number =>
  (ctx.stateBackend!.getState as ReturnType<typeof vi.fn>).mock.calls.length;

/**
 * A provisioning pass, and one that resolves no dynamic reference (a deploy's
 * diff / no-change comparison), where the re-resolution reads no producer state.
 */
const PASSES: Record<string, Partial<ResolverContext>> = {
  provisioning: {},
  comparison: { skipDynamicReferences: true },
};

const READS: Record<string, (exportName: string) => unknown> = {
  'Fn::ImportValue': (name) => ({ 'Fn::ImportValue': name }),
  'Fn::GetStackOutput': (name) => ({
    'Fn::GetStackOutput': { StackName: 'Producer', OutputName: name },
  }),
};

describe('a producer credential read across stacks (go-to-k/cdkd#7831)', () => {
  beforeEach(() => vi.clearAllMocks());

  for (const [pass, passContext] of Object.entries(PASSES)) {
  for (const [readName, read] of Object.entries(READS)) {
    for (const fn of ['Fn::Sub', 'Fn::Join'] as const) {
      for (const arm of readName === 'Fn::ImportValue' ? ['index', 'scan'] : ['state']) {
        it(`masks a credential ${readName} (${arm}, ${pass} pass) an ${fn} embeds`, async () => {
          const ctx = context({
            ...passContext,
            ...(arm === 'index' && { exportIndex: index() }),
          });
          const value = await new IntrinsicFunctionResolver('us-east-1').resolve(
            composite(fn, read('KeyExport')),
            ctx
          );
          // The value sent is unchanged.
          expect(value).toBe(`prefix-${API_KEY}`);
          const resolved = lines().find((l) => l.startsWith(`Resolved ${fn}:`));
          expect(resolved).toBe(`Resolved ${fn}: prefix-***`);
          expect(lines().join('\n')).not.toContain(API_KEY);
          // LOG-ONLY: nothing the save rewrites with.
          expect((ctx.recordedSecretValues as Bag).size).toBe(0);
          expect([...(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag) ?? [])]).toEqual([
            API_KEY,
          ]);
          // A marked index hit reads no producer state in a pass that otherwise reads none.
          if (arm === 'index' && pass === 'comparison') expect(reads(ctx)).toBe(0);
        });
      }
    }
  }
  }

  it('keeps a non-credential export visible and records nothing for it', async () => {
    const ctx = context({ exportIndex: index() });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      composite('Fn::Join', { 'Fn::ImportValue': 'TopicExport' }),
      ctx
    );
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      `Resolved Fn::Join: prefix-${TOPIC_ARN}`
    );
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('records into the print-only bag when the context has one, never the deciding bag', async () => {
    const printing: Bag = new Map();
    const ctx = context({ exportIndex: index(), printingSecrets: printing });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::ImportValue': 'KeyExport' },
      ctx
    );
    expect([...(logOnlyValuesOf.get(printing) ?? [])]).toEqual([API_KEY]);
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('records nothing on a context without the secretNameNeedles callback', async () => {
    const { secretNameNeedles: _omit, ...ctx } = context({ exportIndex: index() });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::ImportValue': 'KeyExport' },
      ctx
    );
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('adds no producer read to a pass that made none (go-to-k/cdkd#4852 gate)', async () => {
    for (const marked of [true, false]) {
      const ctx = context({ exportIndex: index('us-east-1', marked), skipDynamicReferences: true });
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      await resolver.resolve(composite('Fn::Join', { 'Fn::ImportValue': 'KeyExport' }), ctx);
      await resolver.resolve(composite('Fn::Join', { 'Fn::ImportValue': 'TopicExport' }), ctx);
      expect(reads(ctx)).toBe(0);
    }
  });

  it('an unmarked entry (an older binary) is judged where the re-resolution reads the producer anyway', async () => {
    const ctx = context({ exportIndex: index('us-east-1', false) });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolve(composite('Fn::Join', { 'Fn::ImportValue': 'KeyExport' }), ctx);
    await resolver.resolve(composite('Fn::Join', { 'Fn::ImportValue': 'TopicExport' }), ctx);
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      'Resolved Fn::Join: prefix-***'
    );
    // The #4819 physical-id read, made before this change too: once per run.
    expect(reads(ctx)).toBe(1);
  });

  it('an unmarked entry in a pass that reads nothing stays as before (no read, no needle)', async () => {
    const ctx = context({
      exportIndex: index('us-east-1', false),
      skipDynamicReferences: true,
    });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      composite('Fn::Join', { 'Fn::ImportValue': 'KeyExport' }),
      ctx
    );
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
    expect(reads(ctx)).toBe(0);
  });

  it('marks the entry the scan arm patches into the index', async () => {
    const store = {
      lookup: vi.fn(async () => undefined),
      loadCount: 1,
      patchEntry: vi.fn(async () => true),
    } as unknown as ExportIndexStore;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolve({ 'Fn::ImportValue': 'KeyExport' }, context({ exportIndex: store }));
    await resolver.resolve({ 'Fn::ImportValue': 'TopicExport' }, context({ exportIndex: store }));
    expect((store.patchEntry as ReturnType<typeof vi.fn>).mock.calls).toEqual([
      [
        'KeyExport',
        { value: API_KEY, producerStack: 'Producer', producerRegion: 'us-east-1', credential: true },
        { scannedAt: 1 },
      ],
      ['TopicExport', { value: TOPIC_ARN, producerStack: 'Producer', producerRegion: 'us-east-1' }, { scannedAt: 1 }],
    ]);
  });

  it('judges a cross-region entry replaced by the same-named producer in this region (#5176)', async () => {
    // The index's entry came from eu-west-1 and is unmarked; the producer in
    // this region holds the credential, and its record (read by #5176) judges it.
    const ctx = context({
      exportIndex: index('eu-west-1', false),
      skipDynamicReferences: true,
    });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      composite('Fn::Join', { 'Fn::ImportValue': 'KeyExport' }),
      ctx
    );
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      'Resolved Fn::Join: prefix-***'
    );
  });

  it('masks a credential a cross-region index entry serves (no same-region producer)', async () => {
    // A comparison pass, so the re-resolution reads nothing: the marker alone masks it.
    const ctx = context({
      exportIndex: index('eu-west-1'),
      stateBackend: backend('eu-west-1'),
      skipDynamicReferences: true,
    });
    const value = await new IntrinsicFunctionResolver('us-east-1').resolve(
      composite('Fn::Join', { 'Fn::ImportValue': 'KeyExport' }),
      ctx
    );
    expect(value).toBe(`prefix-${API_KEY}`);
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      'Resolved Fn::Join: prefix-***'
    );
    expect(lines().join('\n')).not.toContain(API_KEY);
  });

  describe('cross-account Fn::GetStackOutput (RoleArn)', () => {
    const ROLE = 'arn:aws:iam::210987654321:role/cdkd-reader-7831';
    const crossAccount = (fn: 'Fn::Sub' | 'Fn::Join', output = 'KeyExport'): unknown =>
      composite(fn, {
        'Fn::GetStackOutput': { StackName: 'Producer', OutputName: output, RoleArn: ROLE },
      });

    beforeEach(() => {
      crossAccountRead.mockResolvedValue({ state: producerState(), etag: 'e' });
    });

    for (const fn of ['Fn::Sub', 'Fn::Join'] as const) {
      it(`masks a credential the other account's producer exported in an ${fn}`, async () => {
        const ctx = context();
        const value = await new IntrinsicFunctionResolver('us-east-1').resolve(
          crossAccount(fn),
          ctx
        );
        expect(value).toBe(`prefix-${API_KEY}`);
        expect(crossAccountRead).toHaveBeenCalledTimes(1);
        expect(lines().find((l) => l.startsWith(`Resolved ${fn}:`))).toBe(
          `Resolved ${fn}: prefix-***`
        );
        expect(lines().join('\n')).not.toContain(API_KEY);
        expect((ctx.recordedSecretValues as Bag).size).toBe(0);
      });
    }

    it('keeps a non-credential cross-account export visible', async () => {
      const ctx = context();
      await new IntrinsicFunctionResolver('us-east-1').resolve(
        crossAccount('Fn::Join', 'TopicExport'),
        ctx
      );
      expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
        `Resolved Fn::Join: prefix-${TOPIC_ARN}`
      );
      expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
    });

    it('never seeds the run memo with the other account\'s record', async () => {
      const ctx = context({ exportIndex: index() });
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      await resolver.resolve(crossAccount('Fn::Join'), ctx);
      // A same-account import of the same-named stack still reads THIS account's record.
      await resolver.resolve({ 'Fn::ImportValue': 'KeyExport' }, ctx);
      expect((ctx.stateBackend!.getState as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
    });
  });
});

describe('marked values beyond a whole credential (go-to-k/cdkd#7831 review)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records into a command\'s secretNameSink, never the pass bags', async () => {
    const sink: Bag = new Map();
    const printing: Bag = new Map();
    const ctx = context({
      exportIndex: index(),
      secretNameSink: sink,
      printingSecrets: printing,
      skipDynamicReferences: true,
    });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      { 'Fn::ImportValue': 'KeyExport' },
      ctx
    );
    expect([...(logOnlyValuesOf.get(sink) ?? [])]).toEqual([API_KEY]);
    expect(logOnlyValuesOf.get(printing)).toBeUndefined();
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues as Bag)).toBeUndefined();
  });

  it('masks a marked value that EMBEDS a credential (`user:<key>`), whole', async () => {
    const ctx = context({ exportIndex: index(), skipDynamicReferences: true });
    await new IntrinsicFunctionResolver('us-east-1').resolve(
      composite('Fn::Join', { 'Fn::ImportValue': 'UserExport' }),
      ctx
    );
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe(
      'Resolved Fn::Join: prefix-***'
    );
    expect(reads(ctx)).toBe(0);
  });

  const selectKey = {
    'Fn::Join': [
      '',
      ['x-', { 'Fn::Select': [1, { 'Fn::Split': [':', { 'Fn::ImportValue': 'UserExport' }] }] }],
    ],
  };

  it('a comparison pass masks the part Fn::Select / Fn::Split extracts from a marked value', async () => {
    // The marker's needle is the whole `user:<key>` leaf, and an `Fn::Split` of
    // a whole needle records each piece (go-to-k/cdkd#3100's whole-source arm),
    // so the extracted `<key>` is masked with no producer read.
    const ctx = context({ exportIndex: index(), skipDynamicReferences: true });
    await new IntrinsicFunctionResolver('us-east-1').resolve(selectKey, ctx);
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe('Resolved Fn::Join: x-***');
    expect(lines().join('\n')).not.toContain(API_KEY);
    expect(reads(ctx)).toBe(0);
  });

  it('a provisioning pass masks that extracted part (the #4819 read judges the key itself)', async () => {
    const ctx = context({ exportIndex: index() });
    await new IntrinsicFunctionResolver('us-east-1').resolve(selectKey, ctx);
    expect(lines().find((l) => l.startsWith('Resolved Fn::Join:'))).toBe('Resolved Fn::Join: x-***');
  });
});
