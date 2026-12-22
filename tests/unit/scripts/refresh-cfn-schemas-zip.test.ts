import { describe, it, expect, afterAll } from 'vite-plus/test';
import AdmZip from 'adm-zip';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildFixture,
  downloadSchemaBundle,
  fixtureDiffersIgnoringDate,
  MAX_DOWNLOAD_BYTES,
  MAX_UNCOMPRESSED_BYTES,
  readSchemaBundle,
  refreshFixturesFromEntries,
  serializeFixture,
  zipEntryName,
} from '../../../scripts/refresh-cfn-schemas.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FIXTURES_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'cfn-schemas');
const LAMBDA_FIXTURE = join(FIXTURES_DIR, 'AWS-Lambda-Function.json');

/**
 * Filler entries clear the script's collapse floors, so a small bundle does not abort for the
 * wrong reason.
 */
const FILLER_ENTRIES = 1200;

function bundleWith(entries: Record<string, unknown>, filler = FILLER_ENTRIES): Map<string, string> {
  const map = new Map<string, string>();
  for (const [name, schema] of Object.entries(entries)) {
    map.set(name, JSON.stringify(schema));
  }
  for (let i = map.size; i < filler; i++) {
    map.set(`filler-${i}.json`, JSON.stringify({ typeName: `Filler::T::${i}`, properties: {} }));
  }
  return map;
}

const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-schema-refresh-'));
  scratchDirs.push(dir);
  const writes: Array<{ path: string; text: string }> = [];
  return {
    dir,
    writes,
    writeFixture: (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, 'utf8');
      writes.push({ path, text });
    },
    readFixture: (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  };
}

describe('zipEntryName', () => {
  it('lowercases and dash-joins, which is NOT the committed fixture filename convention', () => {
    expect(zipEntryName('AWS::Lambda::Function')).toBe('aws-lambda-function.json');
    expect(zipEntryName('AWS::BedrockAgentCore::Runtime')).toBe('aws-bedrockagentcore-runtime.json');
  });
});

describe('fixtureDiffersIgnoringDate', () => {
  const schema = JSON.stringify({ properties: { A: { type: 'string' } } });
  const base = buildFixture(schema, 'AWS::Test::Type', '2026-01-01');

  it('reports NO drift when only generatedAt differs', () => {
    const committed = serializeFixture(buildFixture(schema, 'AWS::Test::Type', '2020-05-05'));
    expect(fixtureDiffersIgnoringDate(base, committed)).toBe(false);
  });

  it('reports drift when a property is added', () => {
    const older = JSON.stringify({ properties: {} });
    const committed = serializeFixture(buildFixture(older, 'AWS::Test::Type', '2026-01-01'));
    expect(fixtureDiffersIgnoringDate(base, committed)).toBe(true);
  });

  it('reports drift when a property is REMOVED (the bogus-entry class)', () => {
    const richer = JSON.stringify({ properties: { A: { type: 'string' }, B: { type: 'string' } } });
    const committed = serializeFixture(buildFixture(richer, 'AWS::Test::Type', '2026-01-01'));
    expect(fixtureDiffersIgnoringDate(base, committed)).toBe(true);
  });

  it('treats an absent fixture as drift', () => {
    expect(fixtureDiffersIgnoringDate(base, undefined)).toBe(true);
  });

  it('treats an unparseable committed fixture as drift, so it gets repaired', () => {
    expect(fixtureDiffersIgnoringDate(base, '{ not json')).toBe(true);
  });
});

describe('refreshFixturesFromEntries — the acceptance case (issue #2718)', () => {
  function lambdaBaseline() {
    const committed = JSON.parse(readFileSync(LAMBDA_FIXTURE, 'utf8'));
    expect(
      committed.properties,
      'the real Lambda fixture must carry MemorySize — repoint this probe if AWS retires it'
    ).toContain('MemorySize');
    expect(
      committed.properties.length,
      'the real Lambda fixture must carry a substantial property list, or this ' +
        'probe would be asserting over almost nothing'
    ).toBeGreaterThan(20);

    const liveSchema = {
      properties: Object.fromEntries(
        (committed.properties as string[]).map((p) => [p, { type: 'string' }])
      ),
    };
    return {
      liveSchema,
      expectedText: serializeFixture(
        buildFixture(JSON.stringify(liveSchema), 'AWS::Lambda::Function', '2026-08-13')
      ),
      properties: committed.properties as string[],
    };
  }

  it('a committed fixture MISSING a property is reported drifted and rewritten to carry it', () => {
    const { liveSchema, expectedText } = lambdaBaseline();
    const mutated = JSON.parse(expectedText);
    mutated.properties = mutated.properties.filter((p: string) => p !== 'MemorySize');

    const { dir, writeFixture, readFixture } = scratchDir();
    const path = join(dir, 'AWS-Lambda-Function.json');
    writeFileSync(path, serializeFixture(mutated), 'utf8');

    const summary = refreshFixturesFromEntries({
      entries: bundleWith({ 'aws-lambda-function.json': liveSchema }),
      types: ['AWS::Lambda::Function'],
      fixturesDir: dir,
      generatedAt: '2026-08-13',
      writeFixture,
      readFixture,
    });

    expect(summary.drifted).toEqual(['AWS::Lambda::Function']);
    expect(summary.failed).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8')).properties).toContain('MemorySize');
  });

  /** Keep the capture date different, so `generatedAt` alone could report drift. */
  it('the same fixture UNMUTATED is reported unchanged and left byte-identical', () => {
    const { liveSchema, expectedText } = lambdaBaseline();
    const { dir, writeFixture, readFixture, writes } = scratchDir();
    const path = join(dir, 'AWS-Lambda-Function.json');
    writeFileSync(path, expectedText, 'utf8');

    const summary = refreshFixturesFromEntries({
      entries: bundleWith({ 'aws-lambda-function.json': liveSchema }),
      types: ['AWS::Lambda::Function'],
      generatedAt: '2099-12-31',
      fixturesDir: dir,
      writeFixture,
      readFixture,
    });

    expect(summary.unchanged).toEqual(['AWS::Lambda::Function']);
    expect(summary.drifted).toEqual([]);
    expect(writes).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(expectedText);
  });
});

describe('refreshFixturesFromEntries — skips and floors', () => {
  it('leaves a type with no bundle entry byte-identical and lists it as missing', () => {
    const { dir, writeFixture, readFixture, writes } = scratchDir();
    const absentType = 'AWS::BedrockAgentCore::Browser';
    const path = join(dir, 'AWS-BedrockAgentCore-Browser.json');
    const original = serializeFixture(
      buildFixture(
        JSON.stringify({ properties: { NetworkConfiguration: { type: 'object' } } }),
        absentType,
        '2026-08-13'
      )
    );
    writeFileSync(path, original, 'utf8');

    // Present types keep the missing ratio under the ceiling; otherwise the run aborts before the
    // skip path.
    const present = Array.from({ length: 40 }, (_, i) => `AWS::Test::T${i}`);
    const summary = refreshFixturesFromEntries({
      entries: bundleWith(
        Object.fromEntries(present.map((t) => [zipEntryName(t), { properties: {} }]))
      ),
      types: [absentType, ...present],
      fixturesDir: dir,
      generatedAt: '2026-09-07',
      writeFixture,
      readFixture,
    });

    expect(summary.missing).toEqual([absentType]);
    expect(summary.drifted).not.toContain(absentType);
    expect(writes.map((w) => w.path)).not.toContain(path);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('aborts on an EMPTY type list rather than reporting no drift', () => {
    const { dir, writeFixture, readFixture, writes } = scratchDir();
    expect(() =>
      refreshFixturesFromEntries({
        entries: bundleWith({}),
        types: [],
        fixturesDir: dir,
        generatedAt: '2026-09-07',
        writeFixture,
        readFixture,
      })
    ).toThrow(/No registered resource types/);
    expect(writes).toEqual([]);
  });

  it('aborts on a bundle below the entry floor, writing nothing', () => {
    const { dir, writeFixture, readFixture, writes } = scratchDir();
    expect(() =>
      refreshFixturesFromEntries({
        entries: bundleWith({ 'aws-lambda-function.json': { properties: {} } }, 10),
        types: ['AWS::Lambda::Function'],
        fixturesDir: dir,
        generatedAt: '2026-09-07',
        writeFixture,
        readFixture,
      })
    ).toThrow(/only 10 entries/);
    expect(writes).toEqual([]);
  });

  it('aborts when too many registered types are absent, writing nothing', () => {
    const { dir, writeFixture, readFixture, writes } = scratchDir();
    const types = Array.from({ length: 10 }, (_, i) => `AWS::Test::T${i}`);
    expect(() =>
      refreshFixturesFromEntries({
        entries: bundleWith({ 'aws-test-t0.json': { properties: {} } }),
        types,
        fixturesDir: dir,
        generatedAt: '2026-09-07',
        writeFixture,
        readFixture,
      })
    ).toThrow(/have no entry in the schema bundle/);
    expect(writes).toEqual([]);
  });

  it('tolerates a couple of missing types without aborting (the real 2-of-134 shape)', () => {
    const { dir, writeFixture, readFixture } = scratchDir();
    const types = Array.from({ length: 100 }, (_, i) => `AWS::Test::T${i}`);
    const entries = bundleWith(
      Object.fromEntries(
        types.slice(0, 98).map((t) => [zipEntryName(t), { properties: { A: { type: 'string' } } }])
      )
    );
    const summary = refreshFixturesFromEntries({
      entries,
      types,
      fixturesDir: dir,
      generatedAt: '2026-09-07',
      writeFixture,
      readFixture,
    });
    expect(summary.missing).toHaveLength(2);
    expect(summary.drifted).toHaveLength(98);
  });

  it('records a per-type capture failure without aborting the whole run', () => {
    const { dir, writeFixture, readFixture } = scratchDir();
    const entries = bundleWith({
      'aws-test-good.json': { properties: { A: { type: 'string' } } },
    });
    entries.set('aws-test-bad.json', '{ not json');
    const summary = refreshFixturesFromEntries({
      entries,
      types: ['AWS::Test::Good', 'AWS::Test::Bad'],
      fixturesDir: dir,
      generatedAt: '2026-09-07',
      writeFixture,
      readFixture,
    });
    expect(summary.drifted).toEqual(['AWS::Test::Good']);
    expect(summary.failed.map((f) => f.type)).toEqual(['AWS::Test::Bad']);
  });
});


describe('readSchemaBundle', () => {
  function zipOf(files: Record<string, string>): Buffer {
    const zip = new AdmZip();
    for (const [name, content] of Object.entries(files)) {
      zip.addFile(name, Buffer.from(content, 'utf8'));
    }
    return zip.toBuffer();
  }

  it('reads entries keyed by their basename', () => {
    const entries = readSchemaBundle(zipOf({ 'aws-lambda-function.json': '{"properties":{}}' }));
    expect([...entries.keys()]).toEqual(['aws-lambda-function.json']);
    expect(entries.get('aws-lambda-function.json')).toBe('{"properties":{}}');
  });

  it('keys a nested entry by basename too, so a wrapper directory is survivable', () => {
    const entries = readSchemaBundle(
      zipOf({ 'schemas/aws-lambda-function.json': '{"properties":{}}' })
    );
    expect(entries.has('aws-lambda-function.json')).toBe(true);
  });

  it('ignores non-JSON entries', () => {
    const entries = readSchemaBundle(
      zipOf({ 'README.txt': 'hi', 'aws-s3-bucket.json': '{"properties":{}}' })
    );
    expect([...entries.keys()]).toEqual(['aws-s3-bucket.json']);
  });
});

describe('fixtureDiffersIgnoringDate sees EVERY captured section', () => {
  const BASE = {
    properties: {
      A: { type: 'string' },
      Cfg: { $ref: '#/definitions/Cfg' },
      // Obj stays inline (no $ref) so nested variants do not also move definitionShapes.
      Obj: { type: 'object', properties: { P1: { type: 'string' } } },
    },
    readOnlyProperties: ['/properties/A'],
    createOnlyProperties: ['/properties/A'],
    primaryIdentifier: ['/properties/A'],
    required: ['A'],
    definitions: {
      Cfg: { type: 'object', required: ['Inner'], properties: { Inner: { type: 'string' } } },
    },
    // extractPropertyShapes captures nothing from a schema without handlers.
    handlers: { create: { permissions: [] } },
  };

  const VARIANTS: Array<{ section: string; mutate: (s: typeof BASE) => Record<string, unknown> }> = [
    { section: 'properties', mutate: (s) => ({ ...s, properties: { ...s.properties, B: { type: 'string' } } }) },
    { section: 'readOnlyProperties', mutate: (s) => ({ ...s, readOnlyProperties: [] }) },
    { section: 'createOnlyProperties', mutate: (s) => ({ ...s, createOnlyProperties: [] }) },
    {
      section: 'createOnlyPropertyPaths',
      mutate: (s) => ({
        ...s,
        createOnlyProperties: [...s.createOnlyProperties, '/properties/Obj/P1'],
      }),
    },
    { section: 'primaryIdentifier', mutate: (s) => ({ ...s, primaryIdentifier: [] }) },
    {
      section: 'nestedProperties / nestedPropertyPaths',
      mutate: (s) => ({
        ...s,
        properties: {
          ...s.properties,
          Obj: { type: 'object', properties: { P1: { type: 'string' }, P2: { type: 'string' } } },
        },
      }),
    },
    {
      section: 'definitionShapes',
      mutate: (s) => ({
        ...s,
        definitions: {
          Cfg: { ...s.definitions.Cfg, properties: { Inner: { type: 'array', items: { type: 'string' } } } },
        },
      }),
    },
    {
      section: 'definitionRequired',
      mutate: (s) => ({ ...s, definitions: { Cfg: { ...s.definitions.Cfg, required: [] } } }),
    },
    {
      section: 'nestedRequired',
      mutate: (s) => ({
        ...s,
        properties: { ...s.properties, Obj: { ...s.properties.Obj, required: ['P1'] } },
      }),
    },
    {
      section: 'propertyShapes',
      mutate: (s) => ({
        ...s,
        properties: {
          ...s.properties,
          Obj: { type: 'object', properties: { P1: { type: 'array', items: { type: 'string' } } } },
        },
      }),
    },
  ];

  const committed = serializeFixture(
    buildFixture(JSON.stringify(BASE), 'AWS::Test::Type', '2026-01-01')
  );

  it('reports NO drift for the unmutated base (the control for the table below)', () => {
    const candidate = buildFixture(JSON.stringify(BASE), 'AWS::Test::Type', '2099-12-31');
    expect(fixtureDiffersIgnoringDate(candidate, committed)).toBe(false);
  });

  for (const { section, mutate } of VARIANTS) {
    it(`reports drift when ${section} changes`, () => {
      const candidate = buildFixture(
        JSON.stringify(mutate(BASE)),
        'AWS::Test::Type',
        '2026-01-01'
      );
      expect(fixtureDiffersIgnoringDate(candidate, committed)).toBe(true);
    });
  }

  it('the base actually populates every section it claims to exercise', () => {
    const built = buildFixture(JSON.stringify(BASE), 'AWS::Test::Type', '2026-01-01');
    for (const key of [
      'properties',
      'readOnlyProperties',
      'createOnlyProperties',
      'createOnlyPropertyPaths',
      'primaryIdentifier',
      'nestedProperties',
      'nestedPropertyPaths',
      'definitionShapes',
      'definitionRequired',
      'nestedRequired',
      'propertyShapes',
    ]) {
      expect(built, `buildFixture emitted no ${key}`).toHaveProperty(key);
    }
  });
});

describe('serializeFixture matches the committed corpus byte-for-byte', () => {
  it('round-trips every committed fixture unchanged', () => {
    const files = readdirSync(FIXTURES_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('_'));
    expect(files.length, 'no committed fixtures found — the corpus path is wrong').toBeGreaterThan(100);
    const mismatched: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(FIXTURES_DIR, file), 'utf8');
      if (serializeFixture(JSON.parse(text)) !== text) mismatched.push(file);
    }
    expect(mismatched, 'serializeFixture no longer reproduces these committed fixtures').toEqual([]);
  });

  it('buildFixture emits its keys in the committed canonical order', () => {
    const built = buildFixture(
      JSON.stringify({
        properties: {
          A: { type: 'string', enum: ['a'] },
          Obj: { type: 'object', required: ['P'], properties: { P: {} } },
        },
        readOnlyProperties: ['/properties/A'],
        createOnlyProperties: ['/properties/A'],
        primaryIdentifier: ['/properties/A'],
        required: ['A'],
        handlers: { create: { permissions: [] } },
      }),
      'AWS::Test::Type',
      '2026-01-01'
    );
    expect(Object.keys(built)).toEqual([
      'resourceType',
      'generatedAt',
      'properties',
      'readOnlyProperties',
      'createOnlyProperties',
      'createOnlyPropertyPaths',
      'primaryIdentifier',
      'nestedProperties',
      'nestedPropertyPaths',
      'definitionShapes',
      'definitionRequired',
      'nestedRequired',
      'propertyShapes',
      'propertyTypes',
      'propertyEnums',
    ]);
  });
});

describe('CLI argument handling', () => {
  function run(args: string[]) {
    // Scrub AWS credentials: a regressed refusal would make live AWS calls and rewrite committed
    // fixtures.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('AWS_')) delete env[key];
    }
    env['AWS_EC2_METADATA_DISABLED'] = 'true';
    env['AWS_SHARED_CREDENTIALS_FILE'] = join(REPO_ROOT, 'does-not-exist-credentials');
    env['AWS_CONFIG_FILE'] = join(REPO_ROOT, 'does-not-exist-config');
    return spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/refresh-cfn-schemas.mjs'), ...args], {
      encoding: 'utf8',
      env,
    });
  }

  function fixtureCorpusDigest(): string {
    // Hash contents, not length: a rewritten `generatedAt` keeps the same length.
    const h = createHash('sha256');
    for (const f of readdirSync(FIXTURES_DIR).filter((n) => n.endsWith('.json')).sort()) {
      h.update(f).update('\0').update(readFileSync(join(FIXTURES_DIR, f)));
    }
    return h.digest('hex');
  }
  const corpusBefore = fixtureCorpusDigest();
  afterAll(() => {
    expect(
      fixtureCorpusDigest(),
      'a CLI case mutated the committed fixture corpus — a refusal regressed and the ' +
        'run reached the live DescribeType path'
    ).toBe(corpusBefore);
  });

  it('rejects a near-miss --from-zip typo instead of falling through', () => {
    const r = run(['--from-zipX']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Unknown flag(s): --from-zipX');
  });

  it('rejects an unrelated unknown flag', () => {
    // Assert stderr: without the guard, `-x` becomes a type filter and still exits 1.
    const r = run(['-x']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Unknown flag(s): -x');
  });

  it('refuses an EMPTY positional rather than falling through to a full refresh', () => {
    const r = run(['']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Empty argument');
  });

  it('rejects --from-zip= with an empty value rather than silently downloading', () => {
    const r = run(['--from-zip=']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("requires a path when the '=' form is used");
  });

  it('refuses --from-zip combined with a type filter', () => {
    const r = run(['--from-zip', 'AWS::Lambda::Function']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot be combined');
  });

  it('refuses --from-zip combined with --only-missing', () => {
    const r = run(['--from-zip', '--only-missing']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot be combined');
  });

  it('--help exits 0 and documents the zip mode', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--from-zip');
  });
});

describe('download and decompression bounds', () => {
  function resp(overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => null },
      body: (async function* () {
        yield Buffer.from('x');
      })(),
      ...overrides,
    };
  }

  it('refuses a bundle whose declared content-length is over the cap', async () => {
    const fetchImpl = async () =>
      resp({ headers: { get: () => String(200 * 1024 * 1024) } }) as never;
    await expect(downloadSchemaBundle('http://x', fetchImpl)).rejects.toThrow(/declares .* over the/);
  });

  it('bounds a chunked body that declares NO content-length', async () => {
    let emitted = 0;
    const fetchImpl = async () =>
      resp({
        headers: { get: () => null },
        body: (async function* () {
          for (;;) {
            emitted += 1;
            yield Buffer.alloc(8 * 1024 * 1024, 0x61);
          }
        })(),
      }) as never;
    await expect(downloadSchemaBundle('http://x', fetchImpl)).rejects.toThrow(/mid-download/);
    expect(emitted).toBeLessThan(20);
  });

  it('accepts a small well-formed body', async () => {
    const fetchImpl = async () => resp() as never;
    expect((await downloadSchemaBundle('http://x', fetchImpl)).toString()).toBe('x');
  });

  it('names the redirect refusal, and keeps the cause that distinguishes it', async () => {
    const fetchImpl = async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: new Error('unexpected redirect'),
      });
    };
    await expect(downloadSchemaBundle('http://x', fetchImpl)).rejects.toThrow(
      /redirect is refused.*unexpected redirect/s
    );
  });

  it('actually passes redirect: "error" to fetch', async () => {
    let seen: Record<string, unknown> | undefined;
    const fetchImpl = async (_url: string, init?: Record<string, unknown>) => {
      seen = init;
      return resp() as never;
    };
    await downloadSchemaBundle('http://x', fetchImpl as never);
    expect(seen?.['redirect']).toBe('error');
  });

  it('refuses a non-ok response', async () => {
    const fetchImpl = async () => resp({ ok: false, status: 403, statusText: 'Forbidden' }) as never;
    await expect(downloadSchemaBundle('http://x', fetchImpl)).rejects.toThrow(/HTTP 403/);
  });

  it('refuses a zip whose entries expand past the cap, before extracting them', () => {
    const zip = new AdmZip();
    for (let i = 0; i < 80; i++) {
      zip.addFile(`aws-test-t${i}.json`, Buffer.alloc(1024 * 1024, 0x61));
    }
    expect(() => readSchemaBundle(zip.toBuffer())).toThrow(/expands past the/);
  });

  /**
   * adm-zip bounds inflation only when the declared size is positive, so a zero-size entry is
   * unbounded.
   */
  it('refuses an entry that declares ZERO uncompressed bytes for real compressed data', () => {
    const zip = new AdmZip();
    zip.addFile('aws-test-bomb.json', Buffer.alloc(1024 * 1024, 0x61));
    const buf = zip.toBuffer();

    const CEN_SIG = 0x02014b50;
    let cen = -1;
    for (let i = 0; i + 4 <= buf.length; i++) {
      if (buf.readUInt32LE(i) === CEN_SIG) {
        cen = i;
        break;
      }
    }
    expect(cen, 'no central-directory record found — fixture is wrong').toBeGreaterThanOrEqual(0);
    const compressed = buf.readUInt32LE(cen + 20);
    expect(compressed, 'the entry must carry real compressed data').toBeGreaterThan(0);
    buf.writeUInt32LE(0, cen + 24);

    expect(() => readSchemaBundle(buf)).toThrow(/declares 0 uncompressed bytes/);
  });

  /**
   * adm-zip allocates per directory record before any other check, so only the byte cap bounds
   * that heap.
   */
  it('keeps the worst-case directory parse survivable, so raising the cap is a security decision', () => {
    const MIN_CENTRAL_RECORD_BYTES = 46;
    const HEAP_BYTES_PER_ENTRY = 9500;
    const worstCaseHeapBytes =
      (MAX_DOWNLOAD_BYTES / MIN_CENTRAL_RECORD_BYTES) * HEAP_BYTES_PER_ENTRY;
    expect(worstCaseHeapBytes).toBeLessThan(3 * 1024 * 1024 * 1024);
  });

  it('gives each budget headroom over the REAL bundle in its own dimension', () => {
    const REAL_COMPRESSED_BYTES = 2_989_693;
    const REAL_UNCOMPRESSED_BYTES = 13_991_910;
    expect(
      MAX_DOWNLOAD_BYTES,
      'the download cap must clear the real compressed bundle with headroom'
    ).toBeGreaterThan(2 * REAL_COMPRESSED_BYTES);
    expect(
      MAX_UNCOMPRESSED_BYTES,
      'the uncompressed cap must clear the real bundle EXPANDED — this is the ' +
        'dimension the accumulator in readSchemaBundle compares against'
    ).toBeGreaterThan(2 * REAL_UNCOMPRESSED_BYTES);
    expect(MAX_UNCOMPRESSED_BYTES).toBeGreaterThan(MAX_DOWNLOAD_BYTES);
  });

  it('reads a normal bundle without tripping the cap', () => {
    const zip = new AdmZip();
    zip.addFile('aws-lambda-function.json', Buffer.from('{"properties":{}}'));
    expect(readSchemaBundle(zip.toBuffer()).size).toBe(1);
  });
});

describe('conditionalCreateOnlyPropertyPaths (go-to-k/cdkd#7038)', () => {
  const schemaWith = (extra: Record<string, unknown>): string =>
    JSON.stringify({
      typeName: 'AWS::Test::Type',
      properties: { A: { type: 'string' }, B: { type: 'object' } },
      ...extra,
    });

  it('captures the conditionally create-only paths, sorted, nested ones included', () => {
    const fixture = buildFixture(
      schemaWith({ conditionalCreateOnlyProperties: ['/properties/B/C', '/properties/A'] }),
      'AWS::Test::Type',
      '2026-01-01'
    );
    expect(fixture['conditionalCreateOnlyPropertyPaths']).toEqual([['A'], ['B', 'C']]);
  });

  it('omits the field when the schema declares none, keeping the fixture byte shape', () => {
    const fixture = buildFixture(schemaWith({}), 'AWS::Test::Type', '2026-01-01');
    expect('conditionalCreateOnlyPropertyPaths' in fixture).toBe(false);
  });

  it('reports drift when only the conditional list changes', () => {
    const before = buildFixture(schemaWith({}), 'AWS::Test::Type', '2026-01-01');
    const after = buildFixture(
      schemaWith({ conditionalCreateOnlyProperties: ['/properties/A'] }),
      'AWS::Test::Type',
      '2026-01-01'
    );
    expect(fixtureDiffersIgnoringDate(after, serializeFixture(before))).toBe(true);
  });
});
