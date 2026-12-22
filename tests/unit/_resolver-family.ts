import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SPLIT_DIR = join(import.meta.dirname, '../../src/deployment/intrinsic-resolver');

export const RESOLVER_FAMILY: readonly string[] = [
  'src/deployment/intrinsic-function-resolver.ts',
  ...readdirSync(SPLIT_DIR, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => f.split('\\').join('/'))
    .sort()
    .map((f) => `src/deployment/intrinsic-resolver/${f}`),
];

if (RESOLVER_FAMILY.length < 2) {
  throw new Error(`the resolver family resolved to ${RESOLVER_FAMILY.join(', ')} only`);
}

for (const entry of readdirSync(SPLIT_DIR, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const prefix = `src/deployment/intrinsic-resolver/${entry.name}/`;
  if (!RESOLVER_FAMILY.some((rel) => rel.startsWith(prefix))) {
    throw new Error(`the resolver family holds no module under ${prefix}`);
  }
}

// Deliberately a separate directory walk: it cross-checks the recursive listing above.
const walkTs = (dir: string, rel: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? walkTs(join(dir, e.name), `${rel}${e.name}/`)
      : e.name.endsWith('.ts')
        ? [`src/deployment/intrinsic-resolver/${rel}${e.name}`]
        : []
  );
const missing = walkTs(SPLIT_DIR, '').filter((f) => !RESOLVER_FAMILY.includes(f));
if (missing.length > 0) {
  throw new Error(`the resolver family is missing ${missing.join(', ')}`);
}

export function readResolverFamily(): string {
  const root = join(import.meta.dirname, '../..');
  return RESOLVER_FAMILY.map((rel) => readFileSync(join(root, rel), 'utf8')).join('\n');
}

export function familyLocation(line: number): string {
  const root = join(import.meta.dirname, '../..');
  let first = 1;
  for (const rel of RESOLVER_FAMILY) {
    const count = readFileSync(join(root, rel), 'utf8').split('\n').length;
    if (line < first + count) return `${rel}:${line - first + 1}`;
    first += count;
  }
  return `<past the family>:${line}`;
}
