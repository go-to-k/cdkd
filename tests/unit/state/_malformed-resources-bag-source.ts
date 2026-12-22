import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function malformedBagSourceFiles(): string[] {
  const dir = 'src/state/malformed-resources-bag';
  return [
    `${dir}.ts`,
    ...readdirSync(`${REPO_ROOT}${dir}`, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}/${name}`),
  ];
}

export function isMalformedBagSourceFile(relPath: string): boolean {
  return (
    relPath === 'src/state/malformed-resources-bag.ts' || relPath.startsWith('src/state/malformed-resources-bag/')
  );
}
