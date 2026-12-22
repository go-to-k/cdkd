import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SPLIT_DIR = join(import.meta.dirname, '../../src/deployment/deploy-engine');

function splitModules(dir: string, rel: string): string[] {
  const names = readdirSync(dir).sort();
  const files = names.filter((f) => f.endsWith('.ts')).map((f) => `${rel}/${f}`);
  const nested = names
    .filter((f) => statSync(join(dir, f)).isDirectory())
    .flatMap((d) => {
      const modules = splitModules(join(dir, d), `${rel}/${d}`);
      if (modules.length === 0) {
        throw new Error(`the engine family's nested directory ${rel}/${d} holds no module`);
      }
      return modules;
    });
  return [...files, ...nested];
}

export const ENGINE_FAMILY: readonly string[] = [
  'src/deployment/deploy-engine.ts',
  ...splitModules(SPLIT_DIR, 'src/deployment/deploy-engine'),
];

// Floor: otherwise a renamed directory silently shrinks every fence that asserts an absence.
if (ENGINE_FAMILY.length < 2) {
  throw new Error(`the engine family resolved to ${ENGINE_FAMILY.join(', ')} only`);
}

// Named paths catch a non-recursive listing, which the per-directory floors would never reach.
for (const rel of ['masking/remedy.ts', 'masking/noecho-attributes.ts']) {
  if (!ENGINE_FAMILY.includes(`src/deployment/deploy-engine/${rel}`)) {
    throw new Error(`the engine family is missing the nested module deploy-engine/${rel}`);
  }
}

const NESTED_FLOORS: Readonly<Record<string, number>> = {
  execute: 6,
  'update-in-place': 1,
  'update': 6,
  'deploy-flow': 12,
  replacement: 7,
  'update-replace': 4,
  outputs: 3,
  rollback: 8,
};
for (const [dir, floor] of Object.entries(NESTED_FLOORS)) {
  const held = ENGINE_FAMILY.filter((rel) =>
    rel.startsWith(`src/deployment/deploy-engine/${dir}/`)
  ).length;
  if (held < floor) {
    throw new Error(`the engine family holds ${held} module(s) of deploy-engine/${dir}/, floor ${floor}`);
  }
}

export function readEngineFamily(): string {
  const root = join(import.meta.dirname, '../..');
  return ENGINE_FAMILY.map((rel) => readFileSync(join(root, rel), 'utf8')).join('\n');
}

export function familyLocation(line: number): string {
  const root = join(import.meta.dirname, '../..');
  let first = 1;
  for (const rel of ENGINE_FAMILY) {
    const count = readFileSync(join(root, rel), 'utf8').split('\n').length;
    if (line < first + count) return `${rel}:${line - first + 1}`;
    first += count;
  }
  return `<past the family>:${line}`;
}
