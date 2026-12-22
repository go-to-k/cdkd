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

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const docs = (name: string): string => readFileSync(join(repoRoot, 'docs', name), 'utf8');

const typesIn = (markdown: string): Set<string> =>
  new Set(markdown.match(/AWS::[A-Za-z0-9]+::[A-Za-z0-9]+/g) ?? []);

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
 * The table splits service and resource into two columns, so a plain `AWS::X::Y` scan misses most
 * types.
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
 * Decided at runtime: split providers can define the method in companion files, which a source
 * scan of the provider misses.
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
 * Types whose reader returns undefined by design; cli-drift.md lists them as always drift unknown,
 * not in the read-back table.
 */
const READER_RETURNS_UNDEFINED_BY_DESIGN = new Set<string>();

describe('docs lists derived from source', () => {
  it('cli-drift.md names exactly the types whose provider reads current state', async () => {
    const registered = registeredTypes();
    expect(registered.size).toBeGreaterThanOrEqual(120);

    const implementing = await classesWithReadCurrentState();
    expect(implementing.size).toBeGreaterThanOrEqual(60);

    const expected = new Set(
      [...registered]
        .filter(([type, cls]) => implementing.has(cls) && !READER_RETURNS_UNDEFINED_BY_DESIGN.has(type))
        .map(([type]) => type)
    );
    expect(expected.size).toBeGreaterThanOrEqual(120);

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
    // Match keys only: a type named in the block's comments must not count as a splitter.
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
