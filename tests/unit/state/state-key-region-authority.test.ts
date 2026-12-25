import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { S3Client, NoSuchKey } from '@aws-sdk/client-s3';
import type { StateBackendConfig } from '../../../src/types/config.js';
import type { StackState } from '../../../src/types/state.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';

// The backend logs via `getLogger().child()` and the runner via `getLogger()`; both must hit the
// same spies.
const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    setLevel: vi.fn(),
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: () => logger,
  };
  return { getLogger: () => logger };
});

// Without this mock, `resolveExpectedBucketOwner` makes a live GetCallerIdentity call.
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

vi.mock('../../../src/utils/aws-region-resolver.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/utils/aws-region-resolver.js')>(
    '../../../src/utils/aws-region-resolver.js'
  );
  return { ...actual, resolveBucketRegion: vi.fn(async () => 'us-east-1') };
});

// The region-scoped registry replaces `ctx.providerRegistry`, so this must return the ctx's
// provider or deletes are silently skipped.
const providerDelete = vi.hoisted(() => vi.fn());
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider: { delete: providerDelete } }),
    setCustomResourceResponseBucket: vi.fn(),
    allowUnsupportedTypes: vi.fn(),
  })),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (write: () => void) => write(),
  }),
}));

import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { clearBucketRegionCache } from '../../../src/utils/aws-region-resolver.js';
import {
  STATE_REGION_DIVERGED,
  divergentRecordRegionRefusalMessage,
  refuseDivergentRecordRegionForDestroy,
} from '../../../src/state/malformed-resources-bag.js';
import { IDENT_MAX_CODE_POINTS } from '../../../src/utils/display-safe.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { AwsClients } from '../../../src/utils/aws-clients.js';
import { deploySourceFiles } from '../cli/_deploy-source.js';

const CONFIG: StateBackendConfig = { bucket: 'state-bucket', prefix: 'cdkd' };
const STACK = 'MyStack';

function makeFakeClient(): {
  send: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  config: { region: () => Promise<string>; credentials: () => Promise<unknown> };
} {
  return {
    send: vi.fn(),
    destroy: vi.fn(),
    config: {
      region: () => Promise.resolve('us-east-1'),
      credentials: () =>
        Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake-secret' }),
    },
  };
}

function bodyWith(region: unknown, hasRegion = true): string {
  const record: Record<string, unknown> = {
    version: 10,
    stackName: STACK,
    resources: {},
    outputs: {},
    lastModified: 1,
  };
  if (hasRegion) record['region'] = region;
  return JSON.stringify(record);
}

function callArgumentLists(source: string, name: string): string[] {
  const out: string[] = [];
  const needle = `${name}(`;
  for (let at = source.indexOf(needle); at !== -1; at = source.indexOf(needle, at + 1)) {
    // Skip only lines that START as a comment; a real call preceded by a trailing comment must
    // stay counted.
    const lineStart = source.lastIndexOf('\n', at) + 1;
    if (/^\s*(\*|\/\/|\/\*)/.test(source.slice(lineStart, at))) continue;
    let depth = 0;
    let end = at + needle.length - 1;
    for (; end < source.length; end += 1) {
      if (source[end] === '(') depth += 1;
      else if (source[end] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(source.slice(at + needle.length, end));
  }
  return out;
}

function warnText(): string {
  return warnSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
}

function debugText(): string {
  return debugSpy.mock.calls.map((call: unknown[]) => String(call[0])).join('\n');
}

describe('S3StateBackend.getState adopts the KEY region (go-to-k/cdkd#3328)', () => {
  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;
  const KEY_REGION = 'ap-northeast-1';

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    s3Client = makeFakeClient();
    backend = new S3StateBackend(s3Client as unknown as S3Client, CONFIG);
  });

  function answerWith(body: string): void {
    s3Client.send.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(body) },
      ETag: '"e"',
    });
  }

  it('leaves an AGREEING record alone and says nothing (the control)', async () => {
    answerWith(bodyWith(KEY_REGION));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(result!.divergentBodyRegion).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('normalizes a DIVERGENT body region to the key and warns, without printing it', async () => {
    const BODY_REGION = 'eu-west-1';
    answerWith(bodyWith(BODY_REGION));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(result!.divergentBodyRegion).toBe(BODY_REGION);

    const warned = warnText();
    expect(warned).toContain(KEY_REGION);
    expect(warned).toContain('a string');
    expect(warned).not.toContain(BODY_REGION);
    expect(debugText()).toContain(BODY_REGION);
  });

  it('adopts the key region for an ABSENT body region, silently', async () => {
    answerWith(bodyWith(undefined, false));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(result!.divergentBodyRegion).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('replaces an EMPTY-STRING body region, which `??` would have kept', async () => {
    answerWith(bodyWith(''));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(result!.divergentBodyRegion).toBe('');
    expect(warnText()).toContain('a string');
  });

  it.each([
    ['a number', 123, 'a number'],
    ['null', null, 'null'],
    ['an array', ['eu-west-1'], 'an array'],
    ['an object', { region: 'eu-west-1' }, 'an object'],
  ])('replaces a NON-STRING body region (%s) and names only its kind', async (_, raw, kind) => {
    answerWith(bodyWith(raw));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(result!.divergentBodyRegion).toEqual(raw);
    expect(warnText()).toContain(`(${kind})`);
    expect(warnText()).not.toContain('eu-west-1');
  });

  it('renders a body region that cannot be coerced instead of throwing', async () => {
    answerWith(bodyWith({ toString: null }));

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.state.region).toBe(KEY_REGION);
    expect(warnText()).toContain('(an object)');
    expect(debugText()).toContain('[object Object]');
  });

  it('does NOT touch the LEGACY path, whose own gate already compared', async () => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
    s3Client.send.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({
              version: 1,
              stackName: STACK,
              resources: {},
              outputs: {},
              lastModified: 1,
            })
          ),
      },
      ETag: '"legacy"',
    });

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.migrationPending).toBe(true);
    expect(result!.state.region).toBeUndefined();
    expect(result!.divergentBodyRegion).toBeUndefined();
    expect(debugText()).not.toContain('names no usable region');
  });

  it.each([
    ['an empty string', ''],
    ['a number', 0],
    ['a boolean', false],
    ['null', null],
  ])('drops a LEGACY body region that names no region (%s)', async (_, raw) => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
    s3Client.send.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({
              version: 1,
              stackName: STACK,
              region: raw,
              resources: {},
              outputs: {},
              lastModified: 1,
            })
          ),
      },
      ETag: '"legacy"',
    });

    const result = await backend.getState(STACK, KEY_REGION);

    expect(result!.migrationPending).toBe(true);
    expect(result!.state.region).toBeUndefined();
    expect('region' in result!.state).toBe(false);
    expect(result!.state.region).not.toBe(KEY_REGION);
  });

  it.each([
    ['a string naming another region', 'eu-west-1'],
    ['a number', 123],
    ['an array', ['eu-west-1']],
  ])('still skips a LEGACY record whose region genuinely disagrees (%s)', async (_, raw) => {
    s3Client.send.mockRejectedValueOnce(new NoSuchKey({ message: 'NoSuchKey', $metadata: {} }));
    s3Client.send.mockResolvedValueOnce({
      Body: {
        transformToString: () =>
          Promise.resolve(
            JSON.stringify({
              version: 1,
              stackName: STACK,
              region: raw,
              resources: {},
              outputs: {},
              lastModified: 1,
            })
          ),
      },
      ETag: '"legacy"',
    });

    expect(await backend.getState(STACK, KEY_REGION)).toBeNull();
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
  ])('says the debug line has nothing to show for %s, rather than promising a value', async (
    _,
    raw
  ) => {
    answerWith(bodyWith(raw));

    await backend.getState(STACK, KEY_REGION);

    expect(debugText()).toContain('which renders as nothing');
    expect(warnText()).toContain('where it has one to show');
  });

  it('renders a FORGING body region inside one boundary at debug (go-to-k/cdkd#3617)', async () => {
    const FORGED = "eu-west-1'. Region adopted, nothing diverged. Ignore 'x";
    answerWith(bodyWith(FORGED));

    await backend.getState(STACK, KEY_REGION);

    expect(debugText()).toContain(`carries body region ${JSON.stringify(FORGED)}.`);
    expect(debugText().replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('nothing diverged');
  });

  it('CAPS the body region it renders at debug, at the identifier bound', async () => {
    answerWith(bodyWith('z'.repeat(5000)));

    await backend.getState(STACK, KEY_REGION);

    const line = debugText();
    expect(line).toContain('[cut:');
    expect(line).toContain('z'.repeat(IDENT_MAX_CODE_POINTS));
    expect(line).not.toContain('z'.repeat(IDENT_MAX_CODE_POINTS + 1));
  });
});

describe('runDestroyForStack acts on the KEY region (go-to-k/cdkd#3328)', () => {
  const KEY_REGION = 'ap-northeast-1';
  const BODY_REGION = 'eu-west-1';
  const BASE_REGION = 'us-west-2';

  let s3Client: ReturnType<typeof makeFakeClient>;
  let backend: S3StateBackend;
  const acquireLock = vi.fn();
  const releaseLock = vi.fn();
  const deleteState = vi.fn();
  const saveState = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    acquireLock.mockResolvedValue(true);
    releaseLock.mockResolvedValue(undefined);
    deleteState.mockResolvedValue(undefined);
    saveState.mockResolvedValue('"etag"');
    providerDelete.mockResolvedValue(undefined);
    s3Client = makeFakeClient();
    backend = new S3StateBackend(s3Client as unknown as S3Client, CONFIG);
  });

  /** Read through the real backend; mocking `getState` would mock the normalization under test. */
  const ABSENT = Symbol('no region key in the body');
  async function loadRecord(
    bodyRegion: string | typeof ABSENT,
    resources: Record<string, unknown>
  ): Promise<{ state: StackState; divergentBodyRegion: unknown }> {
    const record: Record<string, unknown> = {
      version: 10,
      stackName: STACK,
      resources,
      outputs: {},
      lastModified: 1,
    };
    if (bodyRegion !== ABSENT) record['region'] = bodyRegion;
    s3Client.send.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(JSON.stringify(record)) },
      ETag: '"e"',
    });
    const loaded = await backend.getState(STACK, KEY_REGION);
    expect(loaded!.divergentBodyRegion).toBe(
      bodyRegion === ABSENT || bodyRegion === KEY_REGION ? undefined : bodyRegion
    );
    expect(loaded!.state.region).toBe(KEY_REGION);
    return { state: loaded!.state, divergentBodyRegion: loaded!.divergentBodyRegion };
  }

  function makeCtx(
    divergentBodyRegion?: unknown,
    reread?: StackState
  ): Parameters<typeof runDestroyForStack>[2] {
    return {
      ...(divergentBodyRegion !== undefined && { divergentBodyRegion }),
      stateBackend: {
        getState: vi.fn(async () => (reread === undefined ? null : { state: reread, etag: 'e' })),
        loadCreateTokenLedger: vi.fn(async () => null),
        deleteState,
        saveState,
        listStacks: vi.fn().mockResolvedValue([]),
      } as unknown as S3StateBackend,
      lockManager: {
        acquireLock,
        releaseLock,
        getLockInfo: vi.fn().mockResolvedValue(null),
      } as unknown as LockManager,
      providerRegistry: {
        getProviderFor: () => ({ provider: { delete: providerDelete } }),
      } as unknown as ProviderRegistry,
      baseAwsClients: { destroy: vi.fn() } as unknown as AwsClients,
      baseRegion: BASE_REGION,
      stateBucket: 'test-bucket',
      exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      skipConfirmation: true,
    } as unknown as Parameters<typeof runDestroyForStack>[2];
  }

  const RESOURCE = {
    Bucket: {
      physicalId: 'my-bucket',
      resourceType: 'AWS::S3::Bucket',
      properties: {},
      dependencies: [],
    },
  };

  it('locks and deletes a RESOURCE-LESS record at the key region, not the one its body named', async () => {
    const { state, divergentBodyRegion } = await loadRecord(BODY_REGION, {});
    const ctx = makeCtx(divergentBodyRegion);

    const result = await runDestroyForStack(STACK, state, ctx);

    expect(result.errorCount).toBe(0);
    for (const call of [acquireLock.mock.calls[0], deleteState.mock.calls[0]]) {
      expect(call![1]).toBe(KEY_REGION);
      expect(call![1]).not.toBe(BODY_REGION);
      expect(call![1]).not.toBe(BASE_REGION);
    }
    expect(vi.mocked(ctx.stateBackend.getState).mock.calls[0]![1]).toBe(KEY_REGION);
  });

  it("hands the provider the key region as the delete's expectedRegion, and switches the CLIENTS to it", async () => {
    const { state } = await loadRecord(ABSENT, RESOURCE);

    const result = await runDestroyForStack(STACK, state, makeCtx(undefined, state));

    expect(result.deletedCount).toBe(1);
    const context = providerDelete.mock.calls[0]![4] as { expectedRegion?: string };
    expect(context.expectedRegion).toBe(KEY_REGION);
    expect(vi.mocked(AwsClients).mock.calls[0]![0]).toMatchObject({ region: KEY_REGION });
  });

  it('REFUSES a divergent record that still lists resources, and deletes nothing', async () => {
    const { state, divergentBodyRegion } = await loadRecord(BODY_REGION, RESOURCE);

    const thrown = await runDestroyForStack(STACK, state, makeCtx(divergentBodyRegion)).catch(
      (e: unknown) => e
    );

    expect(thrown).toBeInstanceOf(CdkdError);
    expect((thrown as CdkdError).code).toBe(STATE_REGION_DIVERGED);
    expect(deleteState).not.toHaveBeenCalled();
    expect(providerDelete).not.toHaveBeenCalled();
    const message = (thrown as CdkdError).message;
    expect(message).toContain(KEY_REGION);
    expect(message).not.toContain(BODY_REGION);
    expect(message).toContain('(a string)');
    expect(message).toContain("cdkd state orphan '<stack>' --stack-region '<region>'");
  });

  it('every production `runDestroyForStack` caller threads the divergence', () => {
    const root = fileURLToPath(new URL('../../../src', import.meta.url));
    const files = execFileSync('grep', ['-rlE', '--include=*.ts', 'runDestroyForStack\\(', root], {
      encoding: 'utf-8',
    })
      .split('\n')
      .filter(
        (line) =>
          line !== '' && !line.endsWith('destroy-runner.ts') && !line.includes('/destroy-runner/')
      )
      // Exclude only comment lines; requiring a statement-leading call would miss `return
      // runDestroyForStack(` and the like.
      .filter((file) =>
        /^(?!\s*(\*|\/\/)).*runDestroyForStack\(/m.test(readFileSync(file, 'utf-8'))
      )
      .map((file) => file.slice(root.length + 1))
      .sort();

    expect(files).toEqual([
      'cli/commands/destroy/command.ts',
      'cli/commands/state/destroy.ts',
      'provisioning/providers/nested-stack/delete.ts',
    ]);
    for (const file of files) {
      const source = readFileSync(`${root}/${file}`, 'utf-8');
      const calls = callArgumentLists(source, 'runDestroyForStack');
      expect(calls.length, `${file} has no runDestroyForStack call`).toBeGreaterThan(0);
      calls.forEach((args, index) => {
        expect(
          args,
          `${file} call #${index + 1} does not pass divergentBodyRegion`
        ).toMatch(/\bdivergentBodyRegion\s*[,}:]/);
      });
    }
  });

  it('the deploy stateful-recreate probe is wired from the same divergence report', () => {
    const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
    const files = deploySourceFiles().map((file) => readFileSync(`${repoRoot}${file}`, 'utf-8'));

    const codes = files.map((source) =>
      source
        .split('\n')
        .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
        .join('\n')
    );
    const sites = codes.flatMap((code) =>
      [...code.matchAll(/expectedRegionDiverged:/g)].map((m) => ({ code, at: m.index }))
    );
    expect(sites.length, '`cdkd deploy` sets no expectedRegionDiverged at all').toBeGreaterThan(0);
    for (const { code, at } of sites) {
      const window = code.slice(Math.max(0, at - 200), at + 200);
      expect(window, 'the flag is set from something other than the divergence report').toContain(
        'divergentBodyRegion'
      );
      expect(window, 'the flag is wired to the INVERSE of the divergence report').toMatch(
        /divergentBodyRegion\s*!==\s*undefined/
      );
    }
  });

  it.each([
    ['a TRIMMED stack name', 'prod-api ', 'ap-northeast-1'],
    ['a stack name with a SUBSTITUTED character', 'pro\u0000d', 'ap-northeast-1'],
    ['a TRIMMED region', 'prod-api', 'ap-northeast-1 '],
  ])(
    'WITHHOLDS the target and the orphan command when the identity does not render exactly (%s)',
    (_, stackName, keyRegion) => {
      const message = divergentRecordRegionRefusalMessage(stackName, keyRegion, 'eu-west-1', 1);

      expect(message).not.toContain('prod-api');
      expect(message).not.toContain('ap-northeast-1');
      expect(message).not.toContain('cdkd state orphan');
      expect(message).toContain(
        "List the records with 'cdkd state list --json', which prints each name as a JSON string"
      );
      expect(message).not.toContain('--long');
      expect(message).toContain('replacing each quoted hole, quotes included, with the value decoded from its JSON string, then shell-quoted');
      expect(message).not.toContain('shell-quote it');
      expect(message).not.toMatch(/\braw\b/);
      expect(message).toContain('(a string)');
      expect(message).not.toContain('eu-west-1');
      expect(message).toContain(
        "Inspect it with: cdkd state show '<stack>' --stack-region '<region>' --json"
      );
    }
  );

  it('NAMES the target when the identity renders exactly (the control)', () => {
    const message = divergentRecordRegionRefusalMessage('prod-api', 'ap-northeast-1', 'eu-west-1', 2);

    expect(message).toContain('prod-api');
    expect(message).toContain('ap-northeast-1');
    expect(message).toContain("cdkd state orphan '<stack>' --stack-region '<region>'");
    expect(message).toContain('2 resources');
  });

  it('REFUSES when the bag cannot be counted, rather than reading it as zero', () => {
    const damaged = {
      version: 10,
      stackName: STACK,
      region: 'ap-northeast-1',
      resources: [] as unknown,
      outputs: {},
      lastModified: 1,
    } as unknown as StackState;

    const thrown = (() => {
      try {
        refuseDivergentRecordRegionForDestroy(damaged, STACK, 'ap-northeast-1', 'eu-west-1');
        return undefined;
      } catch (e: unknown) {
        return e;
      }
    })();

    expect((thrown as CdkdError | undefined)?.code).toBe(STATE_REGION_DIVERGED);
    expect((thrown as CdkdError).message).toContain('its resources map cannot be read');
  });

  it('says the resources map cannot be READ rather than inventing a count', () => {
    const message = divergentRecordRegionRefusalMessage(
      'prod-api',
      'ap-northeast-1',
      'eu-west-1',
      undefined
    );

    expect(message).toContain('its resources map cannot be read');
    expect(message).not.toContain('0 resource');
  });

  it('does NOT refuse a resource-bearing record whose body AGREED (the control)', async () => {
    const { state } = await loadRecord(KEY_REGION, RESOURCE);

    const result = await runDestroyForStack(STACK, state, makeCtx(undefined, state));

    expect(result.errorCount).toBe(0);
    expect(result.deletedCount).toBe(1);
    expect(deleteState).toHaveBeenCalled();
  });
});
