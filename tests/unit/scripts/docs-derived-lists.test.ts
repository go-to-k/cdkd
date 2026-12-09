import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

/**
 * Fences for the lists on public docs pages that are DERIVED from source.
 *
 * A hand-written page carrying a list the code owns goes stale silently, and
 * every gate stays green while it does. Measured when these pages were
 * rewritten: `cli-drift.md` listed about 55 types with a drift read-back where
 * 129 have one, and named three types as "deferred" that had shipped a
 * read-back long before; `cli-export.md` listed twelve composite-id splitters
 * where sixteen are registered, so a reader would have concluded four
 * exportable types were not.
 *
 * These tests are what keeps them in step — the alternative is a generator
 * owning the whole page, which these pages cannot be, since they are prose
 * with the list embedded in it.
 *
 * The two comparisons differ on purpose. The drift table is set-EQUAL to the
 * source, so it is asserted both ways: a phantom row is the same staleness as
 * a missing one. `cli-export.md` legitimately names more types than it has
 * splitters (31 against 16), so that one only asserts nothing is missing.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const docs = (name: string): string => readFileSync(join(repoRoot, 'docs', name), 'utf8');

/** Resource types named in a markdown page's `AWS::X::Y` occurrences. */
const typesIn = (markdown: string): Set<string> =>
  new Set(markdown.match(/AWS::[A-Za-z0-9]+::[A-Za-z0-9]+/g) ?? []);

/**
 * Every type `register-providers.ts` registers, mapped to its provider class.
 *
 * `registry.register('T', x)` binds a shared INSTANCE for the multi-type
 * providers (`ec2Provider`, `apigwProvider`, ...), so a naive
 * `register('T', new X)` match sees roughly half the tree. Resolve the
 * `const x = new X(...)` bindings first.
 */
function registeredTypes(): Map<string, string> {
  const source = readFileSync(
    join(repoRoot, 'src', 'provisioning', 'register-providers.ts'),
    'utf8'
  );
  const bindings = new Map<string, string>();
  for (const m of source.matchAll(/const\s+(\w+)\s*=\s*new\s+(\w+)\s*\(/g)) {
    bindings.set(m[1]!, m[2]!);
  }
  const out = new Map<string, string>();
  for (const m of source.matchAll(
    /registry\.register\(\s*'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'\s*,\s*(?:new\s+(\w+)|(\w+))/g
  )) {
    const cls = m[2] ?? bindings.get(m[3]!);
    if (cls) out.set(m[1]!, cls);
  }
  return out;
}

/**
 * The types `cli-drift.md`'s coverage table names.
 *
 * The table groups by service to stay readable —
 * `` | `AWS::ApiGateway` | `Account`, `Authorizer`, ... | `` — so a plain
 * `AWS::X::Y` scan of the page finds 27 strings where the table holds 129
 * types. Reconstruct the full type from the two columns instead.
 */
function driftTableTypes(): Set<string> {
  const out = new Set<string>();
  for (const line of docs('cli-drift.md').split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1);
    if (cells.length < 2) continue;
    const service = cells[0]!.trim().match(/^`(AWS::[A-Za-z0-9]+)`$/);
    if (!service) continue;
    for (const m of cells[1]!.matchAll(/`([A-Za-z0-9]+)`/g)) {
      out.add(`${service[1]!}::${m[1]!}`);
    }
  }
  return out;
}

/**
 * Provider class names whose instances have a `readCurrentState`.
 *
 * Decided at RUNTIME from each registered provider, not by scanning source: a
 * split provider's method can live in its companion directory as a delegator
 * target or as a prototype-installed function (`ec2-provider.ts`,
 * `glue-provider.ts`), where a text scan of the provider file sees only
 * comments mentioning the name.
 */
async function classesWithReadCurrentState(): Promise<Set<string>> {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, await loadProviderClasses());
  const out = new Set<string>();
  for (const type of registry.getRegisteredTypes()) {
    const provider = registry.getProvider(type) as { readCurrentState?: unknown };
    if (typeof provider.readCurrentState === 'function') out.add(provider.constructor.name);
  }
  return out;
}

/**
 * Types whose provider HAS a `readCurrentState` that returns `undefined` for
 * the type by design, so drift reports them drift unknown (go-to-k/cdkd#6696)
 * and `cli-drift.md` lists them under "always drift unknown", not in the
 * read-back table. The test below CALLS each reader and requires `undefined`,
 * so an entry whose reader starts reading back fails here and moves to the
 * table.
 */
// Empty since `AWS::IAM::UserToGroupAddition` gained its read-back
// (go-to-k/cdkd#6769); kept so the next such type has its place.
const READER_RETURNS_UNDEFINED_BY_DESIGN = new Set<string>();

describe('docs lists derived from source', () => {
  it('cli-drift.md names exactly the types whose provider reads current state', async () => {
    const registered = registeredTypes();
    // Anti-vacuity: a parse regression that stops resolving the shared-instance
    // registrations halves this, and a set-equality check would then pass only
    // if the page halved too. Fail loudly instead.
    expect(registered.size).toBeGreaterThanOrEqual(120);

    const implementing = await classesWithReadCurrentState();
    expect(implementing.size).toBeGreaterThanOrEqual(60);

    const expected = new Set(
      [...registered]
        .filter(([type, cls]) => implementing.has(cls) && !READER_RETURNS_UNDEFINED_BY_DESIGN.has(type))
        .map(([type]) => type)
    );
    expect(expected.size).toBeGreaterThanOrEqual(120);

    // Set equality, not one-directional. The two sides are exactly equal today,
    // so the stricter form is free — and without it a phantom row on the page
    // passes green, which is the same staleness in the other direction.
    const page = driftTableTypes();
    const missing = [...expected].filter((t) => !page.has(t)).sort();
    expect(
      missing,
      'these types have a readCurrentState but are absent from cli-drift.md — the coverage table went stale'
    ).toEqual([]);
    const extra = [...page].filter((t) => !expected.has(t)).sort();
    expect(
      extra,
      'cli-drift.md names these types as having a drift read-back, but no registered provider implements one for them'
    ).toEqual([]);
  });

  it('each by-design undefined reader returns undefined, and cli-drift.md names it as drift unknown', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, await loadProviderClasses());
    const unknownSection = docs('cli-drift.md').split('### Types that are always drift unknown')[1] ?? '';
    for (const type of READER_RETURNS_UNDEFINED_BY_DESIGN) {
      const provider = registry.getProvider(type) as {
        readCurrentState?: (id: string, logicalId: string, type: string) => Promise<unknown>;
      };
      expect(typeof provider.readCurrentState, `${type} has no readCurrentState`).toBe('function');
      await expect(provider.readCurrentState!('id', 'Logical', type)).resolves.toBeUndefined();
      expect(unknownSection, `${type} missing from cli-drift.md's always-drift-unknown table`).toContain(
        `\`${type}\``
      );
    }
  });

  it('cli-export.md names every registered composite-id splitter', () => {
    const source = readFileSync(
      join(repoRoot, 'src', 'cli', 'commands', 'export', 'composite-id-splitters.ts'),
      'utf8'
    );
    const start = source.indexOf('const COMPOSITE_ID_SPLITTERS');
    expect(start, 'COMPOSITE_ID_SPLITTERS moved or was renamed').toBeGreaterThanOrEqual(0);
    const table = source.slice(start, source.indexOf('\n};', start));
    // KEYS only. A whole-slice type scan reads the block's comments too, so a
    // type named only in a comment is counted as a splitter; when that type is
    // also named elsewhere on the page, an assertion passes for the wrong reason
    // and would fail with a message asserting something false.
    const splitters = new Set(
      [...table.matchAll(/^\s*'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)':/gm)].map((m) => m[1]!)
    );
    expect(
      splitters.size,
      'parsed no splitter KEYS — the constant changed shape and this fence measures nothing'
    ).toBeGreaterThanOrEqual(12);

    const page = typesIn(docs('cli-export.md'));
    const missing = [...splitters].filter((t) => !page.has(t)).sort();
    expect(
      missing,
      'these composite-id splitters are registered but absent from cli-export.md — a reader would conclude they cannot be exported'
    ).toEqual([]);
  });

  it('the --no-recreate-import-unsupported help names every type it applies to', () => {
    const table = readFileSync(
      join(repoRoot, 'src', 'cli', 'commands', 'export', 'plan-types.ts'),
      'utf8'
    );
    const start = table.indexOf('const IMPORT_UNSUPPORTED_RECREATABLE_TYPES');
    expect(start).toBeGreaterThanOrEqual(0);
    const types = typesIn(table.slice(start, table.indexOf('\n]);', start)));
    expect(
      types.size,
      'parsed no types out of IMPORT_UNSUPPORTED_RECREATABLE_TYPES'
    ).toBeGreaterThanOrEqual(1);

    const source = readFileSync(join(repoRoot, 'src', 'cli', 'commands', 'export.ts'), 'utf8');
    const optionStart = source.indexOf("'--no-recreate-import-unsupported'");
    expect(optionStart).toBeGreaterThanOrEqual(0);
    const help = source.slice(optionStart, optionStart + 1200);
    const missing = [...types].filter((t) => !help.includes(t)).sort();
    expect(
      missing,
      "these types are in IMPORT_UNSUPPORTED_RECREATABLE_TYPES but the flag's help text does not name them; the string said \"currently only AWS::ApiGatewayV2::Stage\" for the two releases after AWS::IAM::Policy joined"
    ).toEqual([]);
  });
});
