import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function exportSourceFiles(): string[] {
  const dir = fileURLToPath(new URL('../../../src/cli/commands/export/', import.meta.url));
  return [
    fileURLToPath(new URL('../../../src/cli/commands/export.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function readExportSource(): string {
  return exportSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}
