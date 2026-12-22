import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

const SPLIT_DIR = join(import.meta.dirname, '../../src/deployment/rollback-executor');

export const ROLLBACK_FAMILY: readonly string[] = [
  'src/deployment/rollback-executor.ts',
  ...readdirSync(SPLIT_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => f.split(sep).join('/'))
    .sort()
    .map((f) => `src/deployment/rollback-executor/${f}`),
];

if (ROLLBACK_FAMILY.length < 12) {
  throw new Error(`the rollback family resolved to ${ROLLBACK_FAMILY.join(', ')} only`);
}

const NESTED_FLOORS: Record<string, number> = { 'journaled-orphans/': 2, 'replay-reverse-replacement/': 4, 'plan/': 3 };
for (const [dir, floor] of Object.entries(NESTED_FLOORS)) {
  const found = ROLLBACK_FAMILY.filter((f) => f.startsWith(`src/deployment/rollback-executor/${dir}`));
  if (found.length < floor) {
    throw new Error(`the rollback family's ${dir} resolved to ${found.length} module(s), under its floor of ${floor}`);
  }
}

export function readRollbackFamily(): string {
  const root = join(import.meta.dirname, '../..');
  return ROLLBACK_FAMILY.map((rel) => readFileSync(join(root, rel), 'utf8')).join('\n');
}

export function familyLocation(line: number): string {
  const root = join(import.meta.dirname, '../..');
  let first = 1;
  for (const rel of ROLLBACK_FAMILY) {
    const count = readFileSync(join(root, rel), 'utf8').split('\n').length;
    if (line < first + count) return `${rel}:${line - first + 1}`;
    first += count;
  }
  return `<past the family>:${line}`;
}
