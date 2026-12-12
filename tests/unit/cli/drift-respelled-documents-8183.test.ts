import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { ResourceState, StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8183: a measured key whose read model respells the declared
 * document (`CC_READ_BACK_RESPELLED_KEYS`, #8168: an Amplify app's YAML
 * `CustomHeaders` read back as the bare JSON list) compares by parsed value
 * in `cdkd drift`, and `cdkd drift --revert` sends the template's spelling (or
 * the baseline wrapped in the row's key), never the bare read-back
 * `UpdateApp` refuses ("top level must be key value pairs", measured).
 *
 * Generated over EVERY row of the table and a set of spellings (YAML block,
 * YAML re-indented, wrapped JSON compact / pretty / key-reordered on the
 * declared side; JSON compact / pretty / key-reordered on the read-back side),
 * through both entry points' own input selection: the drift command's
 * comparison (`--json`) and its `--revert` payload (`provider.update`).
 */

vi.mock('../../../src/utils/logger.js', () => ({
  reserveStdoutForPayload: vi.fn(),
  getLogger: () => ({
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({}),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const mockSaveState = vi.fn(async () => '"etag-2"');
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: mockSaveState,
  })),
}));

vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockProvider = vi.fn<() => unknown>();
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => mockProvider(),
    getProviderFor: () => ({ provider: mockProvider(), provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { CC_READ_BACK_RESPELLED_KEYS } from '../../../src/provisioning/cc-read-back-respelled-strings.js';

type Doc = Array<{ pattern: string; headers: Array<{ key: string; value: string }> }>;

/** Header lists with YAML-sensitive text (`:`, `#`, quotes, a leading `*`). */
function documents(): Doc[] {
  const patterns = ['**', '*.js', '/img/*'];
  const values = ['v1', 'max-age=0: no-store', "it's #1", '"quoted"', '*', '123'];
  const out: Doc[] = [];
  for (let n = 1; n <= 3; n++) {
    out.push(
      Array.from({ length: n }, (_, i) => ({
        pattern: patterns[i % patterns.length]!,
        headers: Array.from({ length: n - i }, (_, j) => ({
          key: `X-H${i}${j}`,
          value: values[(i * 3 + j + n) % values.length]!,
        })),
      }))
    );
  }
  return out;
}

/** The same document with one header value changed (an out-of-band edit). */
function edited(doc: Doc): Doc {
  const copy = structuredClone(doc);
  const last = copy.at(-1)!.headers.at(-1)!;
  last.value = `${last.value}-oob`;
  return copy;
}

/** Keys of every object in reverse order: a reformatted, key-reordered spelling. */
function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([k, v]) => [k, reordered(v)])
    );
  }
  return value;
}

/** Spellings a template may declare: the console's YAML and JSON (JSON is YAML). */
function declaredSpellings(wrapper: string, doc: Doc): Record<string, string> {
  const wrapped = { [wrapper]: doc };
  return {
    yamlBlock: stringifyYaml(wrapped),
    yamlIndent4: stringifyYaml(wrapped, { indent: 4 }),
    jsonCompact: JSON.stringify(wrapped),
    jsonPretty: JSON.stringify(wrapped, null, 2),
    jsonReordered: JSON.stringify(reordered(wrapped)),
  };
}

/** Spellings the read model may return: the bare list. */
function readBackSpellings(doc: Doc): Record<string, string> {
  return {
    compact: JSON.stringify(doc),
    pretty: JSON.stringify(doc, null, 2),
    reordered: JSON.stringify(reordered(doc)),
  };
}

const ROWS = Object.entries(CC_READ_BACK_RESPELLED_KEYS).flatMap(([type, row]) =>
  Object.entries(row).map(([key, spec]) => ({ type, key, wrapper: spec.readBackUnwraps }))
);

function stateOf(
  type: string,
  properties: Record<string, unknown>,
  observed: Record<string, unknown> | undefined
): { state: StackState; etag: string } {
  const r: ResourceState = {
    physicalId: 'phys-1',
    resourceType: type,
    properties: structuredClone(properties),
    ...(observed !== undefined && { observedProperties: structuredClone(observed) }),
    attributes: {},
    provisionedBy: 'sdk',
  };
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { R: r },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

/** What the last {@link run} rejected with (a `PartialFailureError` on a failed revert). */
let lastError: unknown;

async function run(args: string[]): Promise<string> {
  lastError = undefined;
  const output: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    output.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    const done = cmd.parseAsync(args, { from: 'user' }).catch((e: unknown) => {
      lastError = e;
    });
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
    await done;
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
  return output.join('');
}

/** `cdkd drift --json`: the drifted paths of `R`. */
async function driftedPaths(
  type: string,
  key: string,
  properties: Record<string, unknown>,
  observed: Record<string, unknown> | undefined,
  live: string
): Promise<string[]> {
  mockProvider.mockReturnValue({
    readCurrentState: vi.fn(async () => ({ Name: 'app', [key]: live })),
    update: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
  });
  mockGetState.mockImplementation(async () => stateOf(type, properties, observed));
  const out = await run(['TestStack', '--json']);
  const payload = JSON.parse(out.slice(out.indexOf('['))) as Array<{
    drifted: Array<{ logicalId: string; changes: Array<{ path: string }> }>;
    clean: Array<{ logicalId: string }>;
  }>;
  const stack = payload[0]!;
  const drifted = stack.drifted.find((d) => d.logicalId === 'R');
  if (drifted === undefined) expect(stack.clean.map((c) => c.logicalId)).toEqual(['R']);
  return drifted?.changes.map((c) => c.path) ?? [];
}

/** `cdkd drift --revert --yes`: the value `provider.update` was sent at `key`. */
async function revertSent(
  type: string,
  key: string,
  properties: Record<string, unknown>,
  observed: Record<string, unknown> | undefined,
  live: string,
  liveName = 'app',
  after: unknown = observed?.[key]
): Promise<unknown> {
  let reads = 0;
  const provider = {
    // Drifted on the first read; the baseline's document after the revert.
    readCurrentState: vi.fn(async () =>
      reads++ === 0
        ? { Name: liveName, [key]: live }
        : { Name: 'app', [key]: after }
    ),
    update: vi.fn(async () => ({ physicalId: 'phys-1', wasReplaced: false })),
    create: vi.fn(),
    delete: vi.fn(),
  };
  mockProvider.mockReturnValue(provider);
  mockGetState.mockImplementation(async () => stateOf(type, properties, observed));
  const exit = vi.mocked(process.exit);
  exit.mockClear();
  await run(['TestStack', '--revert', '--yes']);
  expect(provider.update).toHaveBeenCalledTimes(1);
  // The revert's own re-read verifies what it sent: a respelled value read
  // back as the baseline's JSON is applied, so the run exits 0.
  expect(exit.mock.calls.filter((c) => c[0] !== undefined && c[0] !== 0)).toEqual([]);
  expect(lastError).toBeUndefined();
  return (provider.update.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>])[3][key];
}

/** JSON with every object's keys sorted. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as Record<string, unknown>)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])])
          )
        : v;
  return JSON.stringify(sort(value));
}

/** Whether `sent` is a spelling the service accepts for `doc`: a mapping of `wrapper` to it. */
function acceptedSpellingOf(sent: unknown, wrapper: string, doc: Doc): boolean {
  if (typeof sent !== 'string') return false;
  const parsed = parseYaml(sent) as unknown;
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.keys(parsed).length === 1 &&
    canonical((parsed as Record<string, unknown>)[wrapper]) === canonical(doc)
  );
}

describe('drift compares a respelled document by parsed value, revert sends an accepted spelling (#8183)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mockGetState.mockReset();
    mockSaveState.mockClear();
    mockProvider.mockReset();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.useRealTimers();
  });

  it('the table has rows to drive', () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(1);
    for (const row of ROWS) expect(row.wrapper.length, `${row.type}.${row.key}`).toBeGreaterThan(0);
  });

  it('drift: a respelling is clean and an edit is drift, on both baselines', async () => {
    let cases = 0;
    for (const { type, key, wrapper } of ROWS) {
      for (const doc of documents()) {
        const compact = JSON.stringify(doc);
        // Read-back baseline (observedProperties), live respelled.
        for (const [name, live] of Object.entries(readBackSpellings(doc))) {
          const props = { Name: 'app', [key]: declaredSpellings(wrapper, doc)['yamlBlock'] };
          const observed = { Name: 'app', [key]: compact };
          expect(await driftedPaths(type, key, props, observed, live), `${type} observed ${name}`).toEqual([]);
          cases++;
        }
        // Template baseline (no observedProperties), live is the read-back.
        for (const [name, declared] of Object.entries(declaredSpellings(wrapper, doc))) {
          const props = { Name: 'app', [key]: declared };
          expect(await driftedPaths(type, key, props, undefined, compact), `${type} template ${name}`).toEqual([]);
          const oob = JSON.stringify(edited(doc));
          expect(await driftedPaths(type, key, props, undefined, oob), `${type} template ${name} edit`).toEqual([
            key,
          ]);
          cases += 2;
        }
        const observed = { Name: 'app', [key]: compact };
        expect(
          await driftedPaths(type, key, { Name: 'app' }, observed, JSON.stringify(edited(doc))),
          `${type} observed edit`
        ).toEqual([key]);
        cases++;
      }
    }
    expect(cases).toBeGreaterThanOrEqual(ROWS.length * documents().length * 14);
  });

  it('--revert: the declared spelling when it is the baseline, else the baseline wrapped', async () => {
    let cases = 0;
    for (const { type, key, wrapper } of ROWS) {
      for (const doc of documents()) {
        const live = JSON.stringify(edited(doc));
        for (const [baselineName, baseline] of Object.entries(readBackSpellings(doc))) {
          const observed = { Name: 'app', [key]: baseline };
          // Declared as the baseline's document: sent byte for byte as declared.
          for (const [name, declared] of Object.entries(declaredSpellings(wrapper, doc))) {
            const sent = await revertSent(type, key, { Name: 'app', [key]: declared }, observed, live);
            expect(sent, `${type} ${baselineName}/${name}`).toBe(declared);
            cases++;
          }
          // No captured baseline: the template's value goes back as declared,
          // and the revert's re-read (the read-back JSON) verifies it.
          if (baselineName === 'compact') {
            for (const [name, declared] of Object.entries(declaredSpellings(wrapper, doc))) {
              const props = { Name: 'app', [key]: declared };
              const sent = await revertSent(type, key, props, undefined, live, 'app', baseline);
              expect(sent, `${type} template/${name}`).toBe(declared);
              cases++;
            }
          }
          // An --accept moved the baseline off the template, or the template
          // dropped the key: the baseline goes wrapped, never bare.
          const other = declaredSpellings(wrapper, edited(edited(doc)))['yamlBlock'];
          for (const [name, props] of [
            ['accepted', { Name: 'app', [key]: other }],
            ['undeclared', { Name: 'app' }],
          ] as const) {
            const sent = await revertSent(type, key, props, observed, live);
            expect(sent, `${type} ${baselineName}/${name}`).toBe(`{${JSON.stringify(wrapper)}:${baseline}}`);
            expect(acceptedSpellingOf(sent, wrapper, doc), `${type} ${baselineName}/${name}`).toBe(true);
            cases++;
          }
        }
      }
    }
    expect(cases).toBeGreaterThanOrEqual(ROWS.length * documents().length * 21);
  });

  it('--revert of a sibling key alone leaves the respelled key out of the request', async () => {
    // Cloud Control applies the patch on top of its read model, so a key the
    // bag carries unchanged goes out in its read-back spelling (#8168), and
    // the declared YAML reads back as the previous JSON, which the update's
    // silent no-op check takes for an unapplied change (measured, #8183).
    // Left out, the patch removes it from the request and AWS keeps it.
    let cases = 0;
    for (const { type, key, wrapper } of ROWS) {
      for (const doc of documents()) {
        for (const [baselineName, baseline] of Object.entries(readBackSpellings(doc))) {
          const observed = { Name: 'app', [key]: baseline };
          const templates: Array<[string, Record<string, unknown>]> = [
            ...Object.entries(declaredSpellings(wrapper, doc)).map(
              ([name, declared]): [string, Record<string, unknown>] => [
                name,
                { Name: 'app', [key]: declared },
              ]
            ),
            ['undeclared', { Name: 'app' }],
          ];
          for (const [name, props] of templates) {
            const sent = await revertSent(type, key, props, observed, baseline, 'renamed-oob');
            expect(sent, `${type} ${baselineName}/${name}`).toBeUndefined();
            cases++;
          }
        }
      }
    }
    expect(cases).toBeGreaterThanOrEqual(ROWS.length * documents().length * 18);
  });
});
