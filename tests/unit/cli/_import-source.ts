import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function importSourceFiles(): string[] {
  const dir = `${REPO_ROOT}src/cli/commands/import/`;
  return [
    'src/cli/commands/import.ts',
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `src/cli/commands/import/${name}`),
  ];
}

export function readImportSource(): string {
  return importSourceFiles()
    .map((file) => readFileSync(`${REPO_ROOT}${file}`, 'utf8'))
    .join('\n');
}
