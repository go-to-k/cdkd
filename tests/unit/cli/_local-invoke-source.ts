import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function localInvokeSourceFiles(): string[] {
  const dir = fileURLToPath(new URL('../../../src/cli/commands/local-invoke/', import.meta.url));
  return [
    fileURLToPath(new URL('../../../src/cli/commands/local-invoke.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function readLocalInvokeSource(): string {
  return localInvokeSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}
