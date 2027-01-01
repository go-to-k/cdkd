import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * The hook's patterns and `.markgate.yml`'s include must list the same files: a hook-only entry
 * fails open, an include-only entry is inert.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const DESTROY_HOOK = join(repoRoot, '.claude', 'hooks', 'integ-destroy-gate.sh');
const MARKGATE_YML = join(repoRoot, '.markgate.yml');

const read = (p: string): string => readFileSync(p, 'utf8');

/** Floor lives inside each extractor: two that both stop parsing would compare [] to [] and agree. */
const MIN_DESTROY_SCOPE = 9;

function assertFloor(entries: readonly string[], source: string, floor: number): void {
  expect(
    entries.length,
    `${source}: extracted ${entries.length} entries, below the floor of ${floor}. Either the ` +
      `list genuinely shrank (lower the floor deliberately) or this extractor stopped seeing ` +
      `its input -- "the regex matched nothing" and "everything matches" are the same green ` +
      `without this check.`,
  ).toBeGreaterThanOrEqual(floor);
}

const canonical = (entries: readonly string[]): string[] => [...entries].sort();

const PIN_RATIONALE =
  'This list is PINNED. If you are adding an entry, add it here too. If you are REMOVING one, ' +
  'say in the PR body why that file no longer needs real-AWS verification -- a shrinking gate ' +
  'scope is how a file silently stops being verified, and every copy agreeing does not make it ' +
  'right.';

const DESTROY_SCOPE_PIN = [
  'src/analyzer/anomaly-band-delete-edges.ts',
  'src/analyzer/recorded-dependency-cycles.ts',
  'src/analyzer/moved-attr-reader-edges.ts',
  'src/analyzer/pool-default-edges.ts',
  'src/analyzer/ecs-service-runtime-edges.ts',
  'src/analyzer/connect-campaign-delete-edges.ts',
  'src/analyzer/dag-builder.ts',
  'src/analyzer/implicit-delete-deps.ts',
  'src/analyzer/implicit-delete-retained-tables.ts',
  'src/analyzer/lambda-vpc-deps.ts',
  'src/cli/commands/destroy-runner.ts',
  'src/cli/commands/destroy-runner/**',
  'src/cli/commands/destroy.ts',
  'src/cli/commands/destroy/**',
  'src/deployment/deploy-engine/**',
  'src/deployment/deploy-engine.ts',
  'src/deployment/deploy-value-equality.ts',
  'src/deployment/inline-policy-claims.ts',
  'src/deployment/inline-policy-claims/**',
  'src/deployment/label-routing.ts',
  'src/deployment/retry.ts',
  'src/deployment/retryable-errors.ts',
  'src/deployment/retryable-errors/**',
  'src/deployment/rollback-executor.ts',
  'src/deployment/rollback-executor/**',
  'src/provisioning/cloud-control-provider.ts',
  'src/provisioning/cloud-control/**',
  'src/provisioning/provider-registry.ts',
  'src/provisioning/provider-registry/**',
  'src/provisioning/providers/**',
  'src/provisioning/region-check.ts',
];

/**
 * Pins which files are strict: `filtered_delete` misses edits without delete/rollback words, and
 * merged-scope checks ignore buckets.
 */
const DESTROY_STRICT_PIN = [
  'src/analyzer/anomaly-band-delete-edges.ts',
  'src/analyzer/recorded-dependency-cycles.ts',
  'src/analyzer/moved-attr-reader-edges.ts',
  'src/analyzer/pool-default-edges.ts',
  'src/analyzer/ecs-service-runtime-edges.ts',
  'src/analyzer/connect-campaign-delete-edges.ts',
  'src/analyzer/dag-builder.ts',
  'src/analyzer/implicit-delete-deps.ts',
  'src/analyzer/implicit-delete-retained-tables.ts',
  'src/analyzer/lambda-vpc-deps.ts',
  'src/deployment/inline-policy-claims.ts',
  'src/deployment/inline-policy-claims/**',
  'src/deployment/retry.ts',
  'src/deployment/retryable-errors.ts',
  'src/deployment/retryable-errors/**',
  'src/deployment/rollback-executor.ts',
  'src/deployment/rollback-executor/**',
  'src/provisioning/provider-registry.ts',
  'src/provisioning/provider-registry/**',
];

const STRICT_PIN_RATIONALE =
  'The STRICT bucket of integ-destroy-gate.sh changed. Adding an entry is cheap and correct. ' +
  'MOVING one out -- to filtered_delete or provider_pattern -- means changes to that file only ' +
  'trip the gate when their diff text happens to carry delete vocabulary, so say in the PR body ' +
  "why that file's changes always will. REMOVING one drops it from the gate entirely.";

/** Must throw on unsupported regex syntax, never skip it, or the scope list silently shrinks. */
function expandFiniteEre(src: string, source: string): string[] {
  let i = 0;
  const parseAlt = (): string[] => {
    let out = parseSeq();
    while (src[i] === '|') {
      i += 1;
      out = out.concat(parseSeq());
    }
    return out;
  };
  const parseSeq = (): string[] => {
    let acc = [''];
    while (i < src.length && src[i] !== '|' && src[i] !== ')') {
      const parts = parseTerm();
      acc = acc.flatMap((a) => parts.map((p) => a + p));
    }
    return acc;
  };
  const parseTerm = (): string[] => {
    const ch = src[i];
    if (ch === '(') {
      i += 1;
      const inner = parseAlt();
      if (src[i] !== ')') throw new Error(`${source}: unbalanced '(' at offset ${i}`);
      i += 1;
      if (src[i] === '?') {
        i += 1;
        return [...inner, ''];
      }
      return inner;
    }
    if (ch === '\\') {
      i += 2;
      return [src[i - 1]];
    }
    if (ch === '.' && src[i + 1] === '*') {
      i += 2;
      return ['**'];
    }
    if (ch === '^' || ch === '$') {
      i += 1;
      return [''];
    }
    if (!/[A-Za-z0-9_/-]/.test(ch)) {
      throw new Error(`${source}: unsupported regex construct ${JSON.stringify(ch)} at ${i}`);
    }
    i += 1;
    return [ch];
  };
  const out = parseAlt();
  if (i !== src.length) throw new Error(`${source}: trailing input at ${i}: ${src.slice(i)}`);
  return out;
}

const normalizeGlob = (p: string): string => p.replace(/\*\*.*$/, '**');

function destroyHookScope(): string[] {
  const src = read(DESTROY_HOOK);
  const out: string[] = [];
  for (const name of ['strict_delete', 'filtered_delete', 'provider_pattern']) {
    const m = new RegExp(`^\\s*${name}='([^']+)'$`, 'm').exec(src);
    expect(m, `integ-destroy-gate.sh: no ${name}='...' assignment found`).not.toBeNull();
    const entries = expandFiniteEre(m![1], `integ-destroy-gate.sh ${name}`).map(normalizeGlob);
    assertFloor(entries, `integ-destroy-gate.sh ${name}`, 3);
    out.push(...entries);
  }
  assertFloor(out, 'integ-destroy-gate.sh activation patterns', MIN_DESTROY_SCOPE);
  return out;
}

/** The block may end at end of file (`(?![\s\S])`): `integ-destroy` can be the last key. */
function destroyIncludeScope(): string[] {
  const m = /^ {2}integ-destroy:\n([\s\S]*?)(?=^ {2}[a-z][a-z-]*:$|(?![\s\S]))/m.exec(
    read(MARKGATE_YML),
  );
  expect(m, '.markgate.yml: could not locate the integ-destroy gate block').not.toBeNull();
  const out = [...m![1].matchAll(/^\s+- "([^"]+)"$/gm)].map((e) => normalizeGlob(e[1]));
  assertFloor(out, '.markgate.yml integ-destroy.include', MIN_DESTROY_SCOPE);
  return out;
}

function destroyStrictBasenamesFromHookHeader(): string[] {
  const m = /^# - "strict-delete" files \(((?:[a-z0-9-]+(?:\.ts|\/\*\*)(?:,\s*(?:\n#\s+)?)?)+)\):/m.exec(
    read(DESTROY_HOOK),
  );
  expect(
    m,
    'integ-destroy-gate.sh: could not find the header\'s `# - "strict-delete" files (a.ts, ' +
      'b.ts, ...):` enumeration. The anchor was reworded, or an entry is neither a bare ' +
      '`<name>.ts` nor a `<dir>/**`. This REFUSES rather than returning [], which would compare equal to an ' +
      'empty expectation and pass having compared nothing.',
  ).not.toBeNull();
  const out = m![1]
    .replace(/\n#\s+/g, ' ')
    .split(/,\s+/)
    .map((e) => e.trim())
    .filter((e) => e !== '');
  assertFloor(out, 'integ-destroy-gate.sh header strict-delete enumeration', 5);
  return out;
}

function destroyStrictPaths(): string[] {
  const m = /^\s*strict_delete='([^']+)'$/m.exec(read(DESTROY_HOOK));
  expect(m, "integ-destroy-gate.sh: no strict_delete='...' assignment found").not.toBeNull();
  const paths = expandFiniteEre(m![1], 'integ-destroy-gate.sh strict_delete').map(normalizeGlob);
  assertFloor(paths, 'integ-destroy-gate.sh strict_delete', 5);
  return paths;
}

function destroyStrictBasenamesFromPattern(): string[] {
  return destroyStrictPaths().map((p) =>
    p.endsWith('/**')
      ? p.slice(p.lastIndexOf('/', p.length - 4) + 1)
      : p.slice(p.lastIndexOf('/') + 1),
  );
}

describe('integ-destroy hook activation and marker scope name the same files', () => {
  it('neither half names a file the other omits', () => {
    const hookScope = canonical(destroyHookScope());
    const includeScope = canonical(destroyIncludeScope());
    const failOpen = hookScope.filter((p) => !includeScope.includes(p));
    const inert = includeScope.filter((p) => !hookScope.includes(p));

    expect(
      failOpen,
      `FAIL-OPEN: these files ACTIVATE integ-destroy-gate.sh but are absent from ` +
        `.markgate.yml's integ-destroy.include. The hook blocks and consults markgate, but the ` +
        `marker's hash:diff digest never sees the file, so verify returns 0 and the merge goes ` +
        `through with no destroy verification at all. Add them to the include list.`,
    ).toEqual([]);

    expect(
      inert,
      `INERT: these files are in integ-destroy.include but match none of the hook's activation ` +
        `patterns. The marker goes stale for them while the hook passes the PR through before ` +
        `ever reading it -- an invalidated marker nobody consults. Add them to strict_delete, ` +
        `filtered_delete or provider_pattern in integ-destroy-gate.sh.`,
    ).toEqual([]);
  });

  it('holds exactly the pinned scope', () => {
    expect(canonical(destroyHookScope()), PIN_RATIONALE).toEqual(canonical(DESTROY_SCOPE_PIN));
  });

  it('names only paths that exist', () => {
    const missing = destroyHookScope()
      .map((p) => p.replace(/\/\*\*$/, ''))
      .filter((p) => !existsSync(join(repoRoot, p)));
    expect(missing, 'these integ-destroy scope entries name paths that no longer exist').toEqual(
      [],
    );
  });

  it('holds exactly the pinned STRICT bucket (which bucket, not just which files)', () => {
    expect(canonical(destroyStrictPaths()), STRICT_PIN_RATIONALE).toEqual(
      canonical(DESTROY_STRICT_PIN),
    );
  });

  it("the hook's own header enumerates exactly the files strict_delete matches", () => {
    const fromPattern = destroyStrictBasenamesFromPattern();
    expect(
      new Set(fromPattern).size,
      'two strict_delete paths now share a basename, so comparing the header on basenames ' +
        'can no longer see a dropped entry -- compare on full paths instead',
    ).toBe(fromPattern.length);

    const fromHeader = destroyStrictBasenamesFromHookHeader();
    expect(
      canonical(fromHeader),
      "integ-destroy-gate.sh's header comment disagrees with its own `strict_delete` pattern " +
        'about which files are STRICT. The pattern is what runs; the header is what the next ' +
        'reader believes. Which BUCKET a file sits in is a load-bearing decision -- a file ' +
        'documented as strict but actually hunk-filtered is a fail-open for every change whose ' +
        'diff text carries none of the delete vocabulary -- so the two must agree.',
    ).toEqual(canonical(fromPattern));
  });
});
