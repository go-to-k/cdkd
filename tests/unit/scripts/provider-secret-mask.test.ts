import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vite-plus/test';

import {
  analyzeFile,
  auditExemptions,
  buildReport,
  main,
  runCritic,
  runSelfProbes,
  type SelfProbeOutcome,
  type SiteVerdict,
} from '../../../scripts/check-provider-secret-mask.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(REPO_ROOT, 'scripts/check-provider-secret-mask.ts');
const PROVIDERS_DIR = join(REPO_ROOT, 'src/provisioning/providers');
const COMPOSITE_ID = join(REPO_ROOT, 'src/provisioning/composite-id.ts');
const CLOUD_CONTROL_FILE = join(REPO_ROOT, 'src/provisioning/cloud-control-provider.ts');
const CLOUD_CONTROL_DIR = join(REPO_ROOT, 'src/provisioning/cloud-control');
const SPAWN_TIMEOUT_MS = 120_000;

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

let probeBase: string | undefined;

afterAll(() => {
  if (probeBase) rmSync(probeBase, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function copyTree(): string {
  // One reused path: the parse memo keys on absolute path. Empty it so no earlier probe's files
  // survive.
  probeBase ??= mkdtempSync(join(tmpdir(), 'cdkd-mask-probe-'));
  const root = join(probeBase, 'provisioning');
  rmSync(root, { recursive: true, force: true });
  cpSync(PROVIDERS_DIR, join(root, 'providers'), { recursive: true });
  cpSync(COMPOSITE_ID, join(root, 'composite-id.ts'));
  cpSync(CLOUD_CONTROL_FILE, join(root, 'cloud-control-provider.ts'));
  cpSync(CLOUD_CONTROL_DIR, join(root, 'cloud-control'), { recursive: true });
  return join(root, 'providers');
}

function emptyTree(padFiles: number): string {
  const root = join(scratch('cdkd-mask-empty-'), 'provisioning');
  const providers = join(root, 'providers');
  cpSync(COMPOSITE_ID, join(root, 'composite-id.ts'));
  // Both Cloud Control halves must exist, or the scan fails before any floor is evaluated.
  writeFileSync(join(root, 'cloud-control-provider.ts'), 'export const cc = 0;\n');
  mkdirSync(join(root, 'cloud-control'));
  writeFileSync(join(root, 'cloud-control', 'stand-in.ts'), 'export const ccDir = 0;\n');
  writeFileSync(join(root, '.keep'), '');
  rmSync(join(root, '.keep'));
  cpSync(join(PROVIDERS_DIR, 'sns-topic-provider.ts'), join(providers, 'seed.ts'));
  rmSync(join(providers, 'seed.ts'));
  for (let i = 0; i < padFiles; i += 1) {
    writeFileSync(join(providers, `pad-${i}.ts`), `export const pad${i} = ${i};\n`);
  }
  return providers;
}

/**
 * kinesis/shared.ts does not import maskerOrIdentity; an identity-masker probe needs the import to
 * prove anything.
 */
function addMaskerOrIdentityImport(dir: string): void {
  mutate(
    dir,
    'kinesis/shared.ts',
    `import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';`,
    `import { maskDeep, maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';`
  );
}

function mutate(dir: string, file: string, from: string, to: string): void {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  const occurrences = text.split(from).length - 1;
  expect(occurrences, `probe anchor is not unique in ${file}`).toBe(1);
  writeFileSync(path, text.replace(from, to));
}

function mutateAll(dir: string, file: string, from: string, to: string, expected: number): void {
  const path = join(dir, file);
  const text = readFileSync(path, 'utf8');
  expect(text.split(from).length - 1, `probe anchor count in ${file}`).toBe(expected);
  writeFileSync(path, text.split(from).join(to));
}

function run(
  args: readonly string[],
  script = SCRIPT
): { status: number | null; stdout: string; stderr: string } {
  const proc = spawnSync('node', ['--experimental-strip-types', script, ...args], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
    timeout: SPAWN_TIMEOUT_MS,
  });
  return {
    status: proc.status,
    stdout: String(proc.stdout ?? ''),
    stderr: String(proc.stderr ?? ''),
  };
}

function runCheck(dir: string): { status: number | null; stderr: string; stdout: string } {
  return runCritic([`--providers-dir=${dir}`]);
}

function verdicts(source: string): SiteVerdict[] {
  return analyzeFile('probe/case.ts', source).sites.map((site) => site.verdict);
}

const MASK_IMPORT = `import { maskDeep, maskerOrIdentity } from '../masked-retry-logger.js';`;

describe('provider secret-mask critic — classifier', () => {
  it('passes its own self-probes, and reports how many it actually ran', () => {
    const outcome = runSelfProbes();
    expect(outcome.failures).toEqual([]);
    expect(outcome.ran).toBeGreaterThanOrEqual(40);
  });

  it('accepts the direct wrap', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function f(v: unknown, maskSecrets: SecretMasker) {
          throw new Error(\`got \${JSON.stringify(maskDeep(v, maskSecrets))}\`);
        }`)
    ).toEqual(['masked']);
  });

  it('accepts a mask applied UPSTREAM through a const binding', () => {
    expect(
      verdicts(`function f(config: Record<string, unknown>, maskSecrets: SecretMasker) {
          const comment = typeof config['C'] === 'string' ? maskSecrets(config['C']) : '';
          return \`comment \${JSON.stringify(comment)}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('accepts a mask applied inside an upstream .map() callback', () => {
    expect(
      verdicts(`function f(expected: string[], maskSecrets: SecretMasker) {
          const sorted = [...expected].sort().map((a) => maskSecrets(a));
          return \`expected=\${JSON.stringify(sorted)}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('refuses the pre-map array even when the mapped copy is masked', () => {
    expect(
      verdicts(`function f(expected: string[], maskSecrets: SecretMasker) {
          const masked = expected.map((a) => maskSecrets(a));
          use(masked);
          return \`expected=\${JSON.stringify(expected)}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('refuses a .map() whose callback does not mask', () => {
    expect(
      verdicts(`function f(xs: string[]) {
          const shaped = xs.map((a) => a.trim());
          return \`xs=\${JSON.stringify(shaped)}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('resolves an ALIASED maskDeep import', () => {
    expect(
      verdicts(`import { maskDeep as deepMask } from '../masked-retry-logger.js';
        function f(v: unknown, maskSecrets: SecretMasker) {
          return \`got \${JSON.stringify(deepMask(v, maskSecrets))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('refuses a same-named local helper that is NOT the shared walk', () => {
    expect(
      verdicts(`function maskDeep(v: unknown) { return v; }
        function f(v: unknown) {
          return \`got \${JSON.stringify(maskDeep(v))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('derives a masker from a SecretMasker / MaskerFn type annotation', () => {
    expect(
      verdicts(`function f(v: string, mask: MaskerFn) {
          return \`got \${JSON.stringify(mask(v))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('derives a masker from maskerOrIdentity and from a context read', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function a(v: string, context?: CreateContext) {
          const m = maskerOrIdentity(context?.maskSecrets);
          return \`a \${JSON.stringify(m(v))}\`;
        }
        function b(v: string, context?: CreateContext) {
          const m = context?.maskSecrets ?? ((t: string) => t);
          return \`b \${JSON.stringify(m(v))}\`;
        }`)
    ).toEqual(['masked', 'masked']);
  });

  it('grows the masker set through a local WRAPPER, to a fixpoint', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function inner(v: unknown, maskSecrets: SecretMasker) { return maskDeep(v, maskSecrets); }
        function f(v: unknown, maskSecrets: SecretMasker) {
          const outer = (x: unknown): unknown => inner(x, maskSecrets);
          return \`got \${JSON.stringify(outer(v))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('refuses a wrapper that masks a DIFFERENT parameter than the one it takes', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function bogus(v: unknown, other: unknown, maskSecrets: SecretMasker) {
          return maskDeep(other, maskSecrets);
        }
        function f(v: unknown, o: unknown, maskSecrets: SecretMasker) {
          return \`got \${JSON.stringify(bogus(v, o, maskSecrets))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('grows the masker set through a helper PARAMETER every caller threads', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
          throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
        }
        function caller(v: unknown, maskSecrets: SecretMasker) {
          refuse(v, (x: unknown) => maskDeep(x, maskSecrets));
        }`)
    ).toEqual(['masked']);
  });

  it('refuses the same helper as soon as ONE caller omits the masker', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
          throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
        }
        function a(v: unknown, maskSecrets: SecretMasker) {
          refuse(v, (x: unknown) => maskDeep(x, maskSecrets));
        }
        function b(v: unknown) { refuse(v); }`)
    ).toEqual(['raw']);
  });

  it('refuses a helper parameter on an EXPORTED function, whose callers it cannot see', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        export function refuse(input: unknown, maskValue: (v: unknown) => unknown = (v) => v) {
          throw new Error(\`unsupported \${JSON.stringify(maskValue(input))}\`);
        }
        function caller(v: unknown, maskSecrets: SecretMasker) {
          refuse(v, (x: unknown) => maskDeep(x, maskSecrets));
        }`)
    ).toEqual(['raw']);
  });

  it('scopes a threaded parameter to its OWN function', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function refuse(input: unknown, maskValue: (v: unknown) => unknown) {
          throw new Error(\`a \${JSON.stringify(maskValue(input))}\`);
        }
        function other(input: unknown, maskValue: (v: unknown) => unknown) {
          throw new Error(\`b \${JSON.stringify(input)}\`);
        }
        function caller(v: unknown, maskSecrets: SecretMasker) {
          refuse(v, (x: unknown) => maskDeep(x, maskSecrets));
          other(v, (x: unknown) => maskDeep(x, maskSecrets));
        }`)
    ).toEqual(['masked', 'raw']);
  });

  it('refuses a bare parameter, a bag read and a JSON.parse result', () => {
    expect(
      verdicts(`function a(v: unknown) { return \`\${JSON.stringify(v)}\`; }
        function b(properties: Record<string, unknown>) {
          return \`\${JSON.stringify(properties['Value'])}\`;
        }
        function c(text: string) {
          const parsed: unknown = JSON.parse(text);
          return \`\${JSON.stringify(parsed)}\`;
        }`)
    ).toEqual(['raw', 'raw', 'raw']);
  });

  it('refuses an expression that merely MENTIONS a masker', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function f(v: unknown, other: unknown, maskSecrets: SecretMasker) {
          const masked = maskDeep(other, maskSecrets);
          use(masked);
          return \`got \${JSON.stringify(v)}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('requires EVERY arm of a composition, not just one', () => {
    expect(
      verdicts(`function f(a: string, b: string, live: Record<string, unknown>, m: MaskerFn) {
          const cond = a === '' ? m(a) : b;
          return \`x=\${JSON.stringify(cond)} y=\${JSON.stringify({ p: m(a), q: live['B'] })} ` +
        `z=\${JSON.stringify([m(a), b])}\`;
        }`)
    ).toEqual(['raw', 'raw', 'raw']);
  });

  it('accepts a composition when every arm is accepted', () => {
    expect(
      verdicts(`function f(a: string, m: MaskerFn) {
          const cond = a === '' ? m(a) : '';
          return \`x=\${JSON.stringify(cond)} y=\${JSON.stringify({ p: m(a), q: 'lit' })} ` +
        `z=\${JSON.stringify([m(a), 1])}\`;
        }`)
    ).toEqual(['masked', 'masked', 'masked']);
  });

  it('does not credit a SIBLING block’s masked binding', () => {
    expect(
      verdicts(`function f(v: unknown, m: MaskerFn) {
          { const shown = m('x'); use(shown); }
          return \`got \${JSON.stringify(shown)}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('classifies two sites on ONE line independently', () => {
    expect(
      verdicts(`function f(a: string[], b: string[], m: MaskerFn) {
          const masked = a.map((x) => m(x));
          return \`x=\${JSON.stringify(masked)} y=\${JSON.stringify(b)}\`;
        }`)
    ).toEqual(['masked', 'raw']);
  });

  it('finds a MULTI-LINE site, which a line regex misses', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function f(v: unknown, m: MaskerFn) {
          return \`got \${JSON.stringify(
            maskDeep(v, m)
          )} and \${JSON.stringify(
            v
          )}\`;
        }`)
    ).toEqual(['masked', 'raw']);
  });

  it('does not treat a NON-interpolated JSON.stringify as a site', () => {
    expect(verdicts(`function f(v: unknown) { return JSON.stringify(v); }`)).toEqual([]);
  });

  it('refuses an IDENTITY masker, in every spelling', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        const A: MaskerFn = maskerOrIdentity(undefined);
        const B: MaskerFn = maskerOrIdentity();
        function f(v: unknown) {
          const c: MaskerFn = (t) => t;
          return \`a=\${JSON.stringify(A(v))} b=\${JSON.stringify(B(v))} ` +
        `c=\${JSON.stringify(c(v))}\`;
        }`)
    ).toEqual(['raw', 'raw', 'raw']);
  });

  it('keeps the CONTRACT default a mask, since its left arm IS the capability', () => {
    expect(
      verdicts(`function f(v: string, context?: CreateContext) {
          const mask: MaskerFn = context?.maskSecrets ?? ((t: string) => t);
          return \`got \${JSON.stringify(mask(v))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('does NOT refuse a PARAMETER whose DEFAULT is the identity', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function refuse(input: unknown, maskSecrets: SecretMasker = (text) => text) {
          throw new Error(\`got \${JSON.stringify(maskSecrets(input))}\`);
        }`)
    ).toEqual(['masked']);
  });

  it('refuses an IDENTITY handed to the shared walk, in four spellings', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        const IDENT: MaskerFn = maskerOrIdentity(undefined);
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, IDENT))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        const IDENT = maskerOrIdentity(undefined);
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, IDENT))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, (t) => t))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        const HOP_A: MaskerFn = maskerOrIdentity(undefined);
        const HOP_B = HOP_A;
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, HOP_B))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('refuses ANY expression in masker position that is not the capability', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function noMask(value: unknown): unknown { return value; }
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, noMask))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, ((t) => t) as MaskerFn))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        const bag = { m: (t: unknown) => t };
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, bag.m))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('keeps a helper that FORWARDS a received masker green', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function forward(value: unknown, mask: MaskerFn) {
          return \`got \${JSON.stringify(maskDeep(value, mask))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('KNOWN BOUND: believes a no-op DECLARED to be the capability', () => {
    // structuredClone is a no-op the syntax cannot see through; a plain identity function would be
    // refused.
    expect(
      verdicts(`${MASK_IMPORT}
        function noMask(value: unknown): unknown { return structuredClone(value); }
        const FAKE: MaskerFn = noMask;
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, FAKE))}\`;
        }`)
    ).toEqual(['masked']);
    expect(
      verdicts(`${MASK_IMPORT}
        const bag = { maskSecrets: (t: unknown) => t };
        function f(p: Record<string, unknown>) {
          return \`got \${JSON.stringify(maskDeep(p, bag.maskSecrets))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('refuses an IDENTITY function declaration (module-scope or nested) a masker-typed parameter shares a name with', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function maskSecrets(v: unknown): unknown { return v; }
        function maskLeafValue(value: unknown, _m: SecretMasker): unknown { return maskSecrets(value); }
        function other(x: unknown, maskSecrets: SecretMasker): unknown { return maskSecrets(String(x)); }
        function f(raw: unknown, mask: SecretMasker) {
          return \`got \${JSON.stringify(maskLeafValue(raw, mask))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        function maskLeafValue(value: unknown, _m: SecretMasker): unknown {
          function maskSecrets(v: unknown): unknown { return v; }
          return maskSecrets(value);
        }
        function other(x: unknown, maskSecrets: SecretMasker): unknown { return maskSecrets(String(x)); }
        function f(raw: unknown, mask: SecretMasker) {
          return \`got \${JSON.stringify(maskLeafValue(raw, mask))}\`;
        }`)
    ).toEqual(['raw']);
    expect(
      verdicts(`${MASK_IMPORT}
        function maskSecrets(v: unknown): unknown { return v; }
        function other(x: unknown, maskSecrets: SecretMasker): unknown { return maskSecrets(String(x)); }
        function f(raw: unknown) {
          return \`got \${JSON.stringify(maskSecrets(raw))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('still accepts the shared walk handed a REAL capability', () => {
    expect(
      verdicts(`${MASK_IMPORT}
        function f(p: Record<string, unknown>, context?: CreateContext) {
          return \`got \${JSON.stringify(maskDeep(p, maskerOrIdentity(context?.maskSecrets)))}\`;
        }`)
    ).toEqual(['masked']);
  });

  it('resolves the module SPECIFIER rather than suffix-matching it', () => {
    expect(
      verdicts(`import { maskDeep } from './my-masked-retry-logger.js';
        function f(v: unknown, m: SecretMasker) {
          return \`got \${JSON.stringify(maskDeep(v, m))}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('accepts a mask-PRESERVING method chain and refuses it over a raw receiver', () => {
    expect(
      verdicts(`function f(xs: string[], m: MaskerFn) {
          const masked = xs.map((x) => m(x));
          return \`got \${JSON.stringify(masked.filter(Boolean).sort().slice(0, 3))}\`;
        }`)
    ).toEqual(['masked']);
    expect(
      verdicts(`function f(xs: string[]) {
          return \`got \${JSON.stringify(xs.filter(Boolean).sort())}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('accepts a `+` / `&&` composition only when EVERY operand is masked', () => {
    expect(
      verdicts(`function f(a: string, b: string, m: MaskerFn) {
          return \`x=\${JSON.stringify(m(a) + m(b))} y=\${JSON.stringify(m(a) && m(b))}\`;
        }`)
    ).toEqual(['masked', 'masked']);
    expect(
      verdicts(`function f(a: string, b: string, m: MaskerFn) {
          return \`x=\${JSON.stringify(m(a) + b)} y=\${JSON.stringify(b && m(a))}\`;
        }`)
    ).toEqual(['raw', 'raw']);
  });

  it('accepts a TEMPLATE only when every span is masked', () => {
    expect(
      verdicts(`function f(a: string, m: MaskerFn) {
          return \`got \${JSON.stringify(\`[\${m(a)}]\`)}\`;
        }`)
    ).toEqual(['masked']);
    expect(
      verdicts(`function f(a: string, b: string, m: MaskerFn) {
          return \`got \${JSON.stringify(\`[\${m(a)}:\${b}]\`)}\`;
        }`)
    ).toEqual(['raw']);
  });

  it('COUNTS a string-CONCAT stringify without classifying it as a site', () => {
    const analyzed = analyzeFile(
      'probe/concat.ts',
      `function f(v: unknown) { throw new Error('got ' + JSON.stringify(v)); }`
    );
    expect(analyzed.sites).toEqual([]);
    expect(analyzed.concatSites).toBe(1);
  });

  it('hard-fails a file that does not parse rather than reporting zero sites', () => {
    expect(() => analyzeFile('probe/broken.ts', 'function f( {')).toThrow(/failed to parse/);
  });
});

describe('provider secret-mask critic — the real tree', () => {
  const report = buildReport(PROVIDERS_DIR);

  it('leaves no raw site', () => {
    const raw = report.siteList
      .filter((site) => site.verdict === 'raw')
      .map((site) => `${site.file}:${site.line} ${site.expression}`);
    expect(raw).toEqual([]);
  });

  it('measures the population the issue recorded', () => {
    expect(report.sites).toBeGreaterThanOrEqual(41);
    expect(report.masked).toBeGreaterThanOrEqual(37);
    expect(report.filesWithSites).toBeGreaterThanOrEqual(17);
    expect(report.filesScanned).toBeGreaterThanOrEqual(80);
    expect(report.masked + report.exempt).toBe(report.sites);
  });

  it('scans the Cloud Control provider family (issue #5880)', () => {
    expect(report.cloudControlFiles).toBeGreaterThanOrEqual(2);
    expect(report.cloudControlSites).toBeGreaterThanOrEqual(2);
    const ccSites = report.siteList.filter(
      (site) =>
        site.file === 'src/provisioning/cloud-control-provider.ts' ||
        site.file.startsWith('src/provisioning/cloud-control/')
    );
    expect(ccSites.length).toBe(report.cloudControlSites);
    expect(ccSites.filter((site) => site.verdict !== 'masked')).toEqual([]);
    const debugLines = ccSites.filter(
      (site) =>
        (site.file === 'src/provisioning/cloud-control/create.ts' &&
          site.expression === 'maskDeep(Object.keys(ccProperties), mask)') ||
        (site.file === 'src/provisioning/cloud-control/update.ts' &&
          /^maskDeep\( ?patch\.map\(/.test(site.expression))
    );
    expect(debugLines.map((site) => site.verdict)).toEqual(['masked', 'masked']);
  });

  it('keeps the two known FALSE POSITIVES of the naive rule masked', () => {
    const upstream = report.siteList.filter(
      (site) =>
        (site.file.endsWith('asg-provider.ts') && site.expression.endsWith('Sorted')) ||
        (site.file === 'src/provisioning/providers/cloudfront-distribution/core.ts' &&
          site.expression === 'comment')
    );
    expect(upstream.length).toBe(3);
    expect(upstream.every((site) => site.verdict === 'masked')).toBe(true);
  });

  it('keeps KNOWN BOUND (1) true: zero string-CONCAT stringify sites', () => {
    expect(report.concatSites).toBe(0);
  });

  it('counts every exemption as exempt rather than as clean', () => {
    expect(report.exempt).toBe(4);
  });

  it('pins the exempt set by NAME so it cannot quietly grow', () => {
    const exempt = report.siteList
      .filter((site) => site.verdict === 'exempt')
      .map((site) => `${site.file.replace('src/provisioning/providers/', '')} ${site.expression}`)
      .sort();
    expect(exempt).toEqual([
      'custom-resource/lambda-payload.ts parsed',
      's3-bucket-policy-provider.ts bucket',
      'sns-topic-policy-provider.ts topics',
      'sqs-queue-policy-provider.ts queues[0]',
    ]);
  });

  it('reports nothing from the exemption audit', () => {
    expect(auditExemptions(report.siteList)).toEqual([]);
  });

  it('passes end to end against `src/`', () => {
    const proc = run([]);
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain('provider secret-mask check OK');
  }, SPAWN_TIMEOUT_MS);
});

describe('provider secret-mask critic — failure probes on REAL code', () => {
  it('FAILS per SITE when four masked sites in one file lose their wrap', () => {
    const dir = copyTree();
    mutateAll(dir, 'sns-topic/shared.ts', 'JSON.stringify(maskLeaf(logging))', 'JSON.stringify(logging)', 2);
    mutateAll(dir, 'sns-topic/shared.ts', 'JSON.stringify(maskLeaf(entry))', 'JSON.stringify(entry)', 2);
    expect(readFileSync(join(dir, 'sns-topic/shared.ts'), 'utf8')).toContain('maskLeaf(config[');

    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    for (const expr of ['JSON.stringify(logging)', 'JSON.stringify(entry)']) {
      expect(stderr).toContain(expr);
    }
    expect(stderr).not.toContain("JSON.stringify(maskLeaf(config['Protocol']))");
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the local WRAPPER stops delegating to the shared walk', () => {
    const dir = copyTree();
    mutate(
      dir,
      'dynamodb-table/table-helpers.ts',
      '  return maskDeep(value, maskSecrets);\n}',
      '  return value;\n}'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('dynamodb-table/index-throughput.ts');
    expect(stderr).toContain('maskLeafValue(coerced.spec, maskSecrets)');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the single caller stops threading a helper parameter', () => {
    const dir = copyTree();
    mutate(
      dir,
      'sns-topic/shared.ts',
      "normalizeDeliveryStatusProtocolOrThrow(config['Protocol'], logicalId, maskLeaf)",
      "normalizeDeliveryStatusProtocolOrThrow(config['Protocol'], logicalId)"
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('JSON.stringify(maskValue(input))');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS on the exact pre-#2178 shape of a site this change fixed', () => {
    const dir = copyTree();
    mutate(
      dir,
      'kinesis/shared.ts',
      '`strings, got ${JSON.stringify(maskDeep(value, mask))}`',
      '`strings, got ${JSON.stringify(value)}`'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('kinesis/shared.ts');
    expect(stderr).toContain('JSON.stringify(value)');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS an exemption whose site EXPRESSION was rewritten', () => {
    const dir = copyTree();
    mutate(
      dir,
      'custom-resource/lambda-payload.ts',
      'JSON.stringify(parsed)',
      'JSON.stringify(maskDeep(parsed, mask))'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('exempt site');
    expect(stderr).toContain('custom-resource/lambda-payload.ts');
    expect(stderr).toContain('no longer exists');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS an exemption whose site became MASKED with its expression UNCHANGED', () => {
    const dir = copyTree();
    mutate(
      dir,
      'custom-resource/lambda-payload.ts',
      'const parsed: unknown = JSON.parse(payloadString);',
      'const parsed: unknown = maskDeep(JSON.parse(payloadString), maskerOrIdentity(mask));'
    );
    mutate(
      dir,
      'custom-resource/lambda-payload.ts',
      `import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';`,
      `import { maskDeep, maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';`
    );
    expect(readFileSync(join(dir, 'custom-resource/lambda-payload.ts'), 'utf8')).toContain(
      'JSON.stringify(parsed)'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('exempt site');
    expect(stderr).toContain('custom-resource/lambda-payload.ts');
    expect(stderr).toContain('is now MASKED');
    expect(stderr).toContain('drop the entry');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a NEW raw site whose only "mask" is an IDENTITY masker', () => {
    const dir = copyTree();
    addMaskerOrIdentityImport(dir);
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nconst PROBE_IDENTITY: MaskerFn = maskerOrIdentity(undefined);\n` +
        `function probe(secret: unknown): never {\n` +
        `  throw new Error(\`probe \${JSON.stringify(PROBE_IDENTITY(secret))}\`);\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('kinesis/shared.ts');
    expect(stderr).toContain('JSON.stringify(PROBE_IDENTITY(secret))');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a new site whose mask is the shared walk handed an IDENTITY', () => {
    const dir = copyTree();
    addMaskerOrIdentityImport(dir);
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    const anchor = 'export function isKmsEncryption(';
    expect(text.split(anchor).length - 1, 'probe anchor is not unique').toBe(1);
    writeFileSync(
      path,
      text.replace(
        anchor,
        `const __PROBE_IDENTITY: MaskerFn = maskerOrIdentity(undefined);\n` +
          `function __probeIdentityMasked(properties: Record<string, unknown>): string {\n` +
          `  return \`probe \${JSON.stringify(maskDeep(properties, __PROBE_IDENTITY))}\`;\n}\n\n` +
          anchor
      )
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('kinesis/shared.ts');
    expect(stderr).toContain('JSON.stringify(maskDeep(properties, __PROBE_IDENTITY))');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a string-CONCAT stringify rather than leaving KNOWN BOUND (1) unfenced', () => {
    const dir = copyTree();
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nexport function probeConcat(value: unknown): never {\n` +
        `  throw new Error('probe ' + JSON.stringify(value));\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('concatenation(s)');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a bare message-sink stringify rather than leaving KNOWN BOUND (5) unfenced', () => {
    const dir = copyTree();
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nexport function probeBareSink(value: unknown, logger: { warn(m: string): void }) {\n` +
        `  logger.warn(JSON.stringify(value));\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('STRAIGHT to a message sink');
    expect(stderr).toContain('kinesis/shared.ts');
    expect(stderr).toContain('(logger call)');
  }, SPAWN_TIMEOUT_MS);

  it('does NOT fail a bare sink whose value already reached a masker', () => {
    const dir = copyTree();
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nexport function probeMaskedSink(\n` +
        `  value: unknown,\n  maskSecrets: SecretMasker,\n  logger: { warn(m: string): void }\n` +
        `) {\n  logger.warn(JSON.stringify(maskDeep(value, maskSecrets)));\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(stderr).not.toContain('STRAIGHT to a message sink');
    expect(status).toBe(0);
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a FACTORY throw, the 33-site spelling the first cut of bound (5) missed', () => {
    const dir = copyTree();
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nexport class ProbeFactory {\n` +
        `  private wrapError(message: string): Error { return new Error(message); }\n` +
        `  run(value: unknown): never { throw this.wrapError(JSON.stringify(value)); }\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('STRAIGHT to a message sink');
    expect(stderr).toContain('(error factory)');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS an unconverged masker set, and NAMES the file', () => {
    const dir = copyTree();
    const path = join(dir, 'kinesis/shared.ts');
    const text = readFileSync(path, 'utf8');
    const links = Array.from(
      { length: 10 },
      (_unused, i) => `  const __w${11 - i} = (v: unknown): unknown => __w${10 - i}(v);`
    ).join('\n');
    writeFileSync(
      path,
      `${text}\nexport function probeTruncation(p: Record<string, unknown>, m: SecretMasker) {\n` +
        `${links}\n` +
        `  const __w1 = (v: unknown): unknown => maskDeep(v, m);\n` +
        `  return \`got \${JSON.stringify(__w11(p))}\`;\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    // Assert on the truncation line only: per-site failures name the same file.
    const truncationLine = stderr
      .split('\n')
      .find((line) => line.includes('masker-set') && line.includes('growth cap'));
    expect(truncationLine, 'no truncation failure line in stderr').toBeDefined();
    expect(truncationLine).toContain('kinesis/shared.ts');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when a SECOND site appears with an exempt expression', () => {
    const dir = copyTree();
    const path = join(dir, 'sqs-queue-policy-provider.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(
      path,
      `${text}\nexport function extra(queues: unknown[]): string {\n  return \`also \${JSON.stringify(queues[0])}\`;\n}\n`
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('matches 2 unmasked site(s)');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when a scanned file does not parse, rather than counting zero sites', () => {
    const dir = copyTree();
    writeFileSync(join(dir, 'broken-provider.ts'), 'function f( {\n');
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('failed to parse');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the composite-id.ts sibling is missing rather than skipping it', () => {
    const dir = copyTree();
    rmSync(join(dir, '..', 'composite-id.ts'));
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('composite-id.ts is missing');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the Cloud Control class file is renamed away (issue #5894)', () => {
    const dir = copyTree();
    const root = join(dir, '..');
    renameSync(join(root, 'cloud-control-provider.ts'), join(root, 'cc-provider-renamed.ts'));
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain(
      "Cloud Control provider family's class file cloud-control-provider.ts is missing"
    );
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the Cloud Control directory is renamed away (issue #5894)', () => {
    const dir = copyTree();
    const root = join(dir, '..');
    renameSync(join(root, 'cloud-control'), join(root, 'cc-renamed'));
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain("Cloud Control provider family's directory cloud-control/ is missing");
  }, SPAWN_TIMEOUT_MS);

  it('FAILS on a Cloud Control stat error other than ENOENT rather than skipping that half', () => {
    // A self-referencing symlink makes stat fail with ELOOP, not ENOENT.
    const dir = copyTree();
    const root = join(dir, '..');
    rmSync(join(root, 'cloud-control'), { recursive: true, force: true });
    symlinkSync(join(root, 'cloud-control'), join(root, 'cloud-control'));
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain(`cannot stat ${join(root, 'cloud-control')}`);
  }, SPAWN_TIMEOUT_MS);

  it('FAILS a raw site injected into the REAL Cloud Control provider (issue #5880)', () => {
    const dir = copyTree();
    const cc = join(dir, '..', 'cloud-control', 'create.ts');
    writeFileSync(
      cc,
      `${readFileSync(cc, 'utf8')}\nexport function probeRaw5880(properties: unknown, logger: { warn(m: string): void }) {\n` +
        '  logger.warn(`bad ${JSON.stringify(properties)}`);\n}\n'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).toContain('src/provisioning/cloud-control/create.ts:');
    expect(stderr).toContain('`JSON.stringify(properties)` is interpolated');
  }, SPAWN_TIMEOUT_MS);

  it('scans a NEW module under cloud-control/** (issue #5880)', () => {
    const dir = copyTree();
    const root = join(dir, '..');
    writeFileSync(
      join(root, 'cloud-control', 'probe-5880.ts'),
      'export function probeRaw5880(properties: unknown, logger: { warn(m: string): void }) {\n' +
        '  logger.warn(`bad ${JSON.stringify(properties)}`);\n}\n'
    );
    const { status, stderr } = runCheck(dir);
    expect(status).toBe(1);
    expect(stderr).not.toContain('Cloud Control provider family');
    expect(stderr).toContain('src/provisioning/cloud-control/probe-5880.ts:');
  }, SPAWN_TIMEOUT_MS);
});

describe('provider secret-mask critic — floors', () => {
  it('FAILS the file floor on a tree that collapsed to nothing', () => {
    const { status, stderr } = runCheck(emptyTree(0));
    expect(status).toBe(1);
    expect(stderr).toContain('source files scanned');
    expect(stderr).toContain('scan regression?');
  }, SPAWN_TIMEOUT_MS);

  it('FAILS the SITE floor once the file floor is cleared', () => {
    const { status, stderr } = runCheck(emptyTree(70));
    expect(status).toBe(1);
    expect(stderr).not.toContain('source files scanned');
    expect(stderr).toContain('interpolated `JSON.stringify` sites found');
  }, SPAWN_TIMEOUT_MS);

  it('names the three remaining floors by LABEL when a tree trips them', () => {
    const { status, stderr } = runCheck(emptyTree(0));
    expect(status).toBe(1);
    expect(stderr).toContain('pre-stringify masked sites');
    expect(stderr).toContain('files carrying a site');
    expect(stderr).toContain('derived masker names');
    expect(stderr).toContain('sites in the Cloud Control family');
    expect(stderr).not.toContain('Cloud Control family files scanned');
  }, SPAWN_TIMEOUT_MS);
});

describe('provider secret-mask critic — the self-probe channel is itself fenced', () => {
  it('runs the probes in the REAL binary and reports the count in --json', () => {
    const proc = run(['--json']);
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.selfProbesRun).toBeGreaterThanOrEqual(40);
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when a probe fails, so the channel reaches the exit code', () => {
    const failing = (): SelfProbeOutcome => ({
      failures: ['self-probe "synthetic": expected [masked], got [raw]'],
      ran: 46,
    });
    expect(main([`--providers-dir=${PROVIDERS_DIR}`], failing)).toBe(1);
  }, SPAWN_TIMEOUT_MS);

  it('FAILS when the runner reports almost no probes evaluated', () => {
    const inert = (): SelfProbeOutcome => ({ failures: [], ran: 0 });
    expect(main([`--providers-dir=${PROVIDERS_DIR}`], inert)).toBe(1);
  }, SPAWN_TIMEOUT_MS);

  it('PASSES with a healthy injected runner, so the two above are not vacuous', () => {
    const healthy = (): SelfProbeOutcome => ({ failures: [], ran: 46 });
    expect(main([`--providers-dir=${PROVIDERS_DIR}`], healthy)).toBe(0);
  }, SPAWN_TIMEOUT_MS);
});

describe('provider secret-mask critic — entrypoint mechanics', () => {
  it('still runs when invoked through a SYMLINK', () => {
    const link = join(scratch('cdkd-mask-link-'), 'link.ts');
    symlinkSync(SCRIPT, link);
    const proc = run([], link);
    expect(proc.status).toBe(0);
    expect(proc.stdout).toContain('provider secret-mask check OK');
  }, SPAWN_TIMEOUT_MS);

  it('emits json whose counts are derived from the site list, not restated', () => {
    const proc = run(['--json']);
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(proc.stdout).not.toContain('provider secret-mask check OK');
    expect(proc.stderr).toContain('provider secret-mask check OK');

    const byVerdict = (verdict: string) =>
      parsed.siteList.filter((site: { verdict: string }) => site.verdict === verdict).length;
    expect(byVerdict('masked')).toBe(parsed.masked);
    expect(byVerdict('raw')).toBe(parsed.raw);
    expect(byVerdict('exempt')).toBe(parsed.exempt);
    expect(parsed.masked + parsed.raw + parsed.exempt).toBe(parsed.sites);
    expect(new Set(parsed.siteList.map((site: { file: string }) => site.file)).size).toBe(
      parsed.filesWithSites
    );
  }, SPAWN_TIMEOUT_MS);

  it('rejects an unrecognized flag rather than falling through to a silent pass', () => {
    const proc = run(['--chekc']);
    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('Unrecognized argument');
  }, SPAWN_TIMEOUT_MS);
});

describe('provider secret-mask critic — CI wiring', () => {
  const VITE_CONFIG = readFileSync(join(REPO_ROOT, 'vite.config.ts'), 'utf8');
  const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

  function registeredChecks(): Map<string, string> {
    const out = new Map<string, string>();
    for (const match of VITE_CONFIG.matchAll(
      /'(audit:[a-z0-9:-]*:check)':\s*\{([\s\S]*?)\n {6}\}/g
    )) {
      out.set(match[1]!, match[2]!);
    }
    return out;
  }

  function invokedChecks(): Set<string> {
    return new Set(
      [...CI_YML.matchAll(/^ +- run: vp run (audit:[a-z0-9:-]*:check)$/gm)].map((m) => m[1]!)
    );
  }

  const NOT_IN_CI: ReadonlyMap<string, string> = new Map([
    [
      'audit:aws-cli-removals:check',
      'needs a local AWS CLI source checkout (`--aws-root`), which no CI runner has',
    ],
    [
      'audit:credential-attributes:check',
      'a pure staleness check: CI already regenerates the table through `gen:all-matrices` and fails on the diff',
    ],
    [
      'audit:getatt-attributes:check',
      'a pure staleness check: CI already regenerates the table through `gen:all-matrices` and fails on the diff',
    ],
    [
      'audit:module-scope-mock-defaults:check',
      'CI already enforces it through `module-scope-mock-defaults.test.ts` in the unit shards; the task is the same verdict from the command line',
    ],
  ]);

  it('parses a plausible number of critics out of both files', () => {
    expect(registeredChecks().size).toBeGreaterThanOrEqual(10);
    expect(invokedChecks().size).toBeGreaterThanOrEqual(9);
    expect(registeredChecks().has('audit:coverage:check')).toBe(true);
    expect(registeredChecks().has('audit:provider-secret-mask:check')).toBe(true);
    expect(invokedChecks().has('audit:provider-secret-mask:check')).toBe(true);
  });

  it('registers this critic with the cache DISABLED', () => {
    const block = registeredChecks().get('audit:provider-secret-mask:check');
    expect(block).toBeDefined();
    expect(block).toContain('scripts/check-provider-secret-mask.ts');
    expect(block).toContain('cache: false');
  });

  it('runs every registered critic in CI, bar the reasoned exclusions', () => {
    const missing = [...registeredChecks().keys()]
      .filter((task) => !invokedChecks().has(task) && !NOT_IN_CI.has(task))
      .sort();
    expect(
      missing,
      `registered in vite.config.ts but never run by ci.yml:\n  ${missing.join('\n  ')}`
    ).toEqual([]);
  });

  it('registers every critic CI runs', () => {
    const unregistered = [...invokedChecks()].filter((task) => !registeredChecks().has(task)).sort();
    expect(
      unregistered,
      `ci.yml runs these, but vite.config.ts registers no such task:\n  ${unregistered.join('\n  ')}`
    ).toEqual([]);
  });

  it('keeps every CI exclusion live', () => {
    for (const [task, reason] of NOT_IN_CI) {
      expect(registeredChecks().has(task), `${task} is no longer registered — drop the exclusion`).toBe(
        true
      );
      expect(
        invokedChecks().has(task),
        `${task} IS run by CI now (reason on file: "${reason}") — drop the exclusion`
      ).toBe(false);
    }
  });

  it('every registered critic disables the cache', () => {
    const cached = [...registeredChecks()]
      .filter(([, block]) => !block.includes('cache: false'))
      .map(([task]) => task)
      .sort();
    expect(cached, `these critics can replay a stale green:\n  ${cached.join('\n  ')}`).toEqual([]);
  });
});
