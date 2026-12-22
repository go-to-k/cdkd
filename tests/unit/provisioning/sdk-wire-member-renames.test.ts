import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { MEMBER_RENAMES } from './sdk-wire-member-renames.js';
import { CALL_ROOTS } from './sdk-wire-call-roots.js';

const DIR = new URL('.', import.meta.url);
const FIXTURES = new URL('../../fixtures/cfn-schemas/', import.meta.url);

function wireTypes(): Set<string> {
  const files = readdirSync(DIR).filter(
    (f) => /^sdk-wire-cases.*\.ts$/.test(f) || /^sdk-wire-coverage.*\.test\.ts$/.test(f)
  );
  const types = new Set<string>();
  for (const f of files) {
    const text = readFileSync(new URL(f, DIR), 'utf8');
    const named =
      /(?:resourceType:\s*|\btc\(\s*|\bconst [A-Z_]+ = )'(AWS::[A-Za-z0-9]+::[A-Za-z0-9]+)'/g;
    for (const m of text.matchAll(named)) types.add(m[1]!);
  }
  return types;
}

describe('sdk-wire inputs', () => {
  it('names only cased resource types in MEMBER_RENAMES and CALL_ROOTS', () => {
    const types = wireTypes();
    expect(types.size).toBeGreaterThan(100);
    expect(Object.keys(MEMBER_RENAMES).filter((t) => !types.has(t))).toEqual([]);
    expect(Object.keys(CALL_ROOTS).filter((t) => !types.has(t))).toEqual([]);
  });

  it('names a command only as a whole container, at the root', () => {
    const bad: string[] = [];
    for (const [type, { containers = {} }] of Object.entries(MEMBER_RENAMES)) {
      for (const [key, names] of Object.entries(containers)) {
        for (const n of names) {
          if (/Command\b/.test(n) && !/^[A-Za-z0-9]+Command(:[a-z0-9-]+)?$/.test(n)) {
            bad.push(`${type} ${key} ${n}`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('reads a real nested-path population from the fixtures', () => {
    // Literal floor: the capture omits an empty `nestedPropertyPaths`, so a capture regression
    // would otherwise pass vacuously.
    let typesWithPaths = 0;
    let pathCount = 0;
    for (const t of wireTypes()) {
      const file = new URL(`${t.replaceAll('::', '-')}.json`, FIXTURES);
      if (!existsSync(file)) continue;
      const nested = (
        JSON.parse(readFileSync(file, 'utf8')) as { nestedPropertyPaths?: Record<string, string[]> }
      ).nestedPropertyPaths;
      if (nested === undefined || Object.keys(nested).length === 0) continue;
      typesWithPaths++;
      pathCount += Object.values(nested).reduce((n, p) => n + p.length, 0);
    }
    expect(typesWithPaths).toBeGreaterThanOrEqual(100);
    expect(pathCount).toBeGreaterThanOrEqual(4000);
  });
});
