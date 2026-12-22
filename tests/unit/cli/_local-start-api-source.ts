import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripModuleWiring } from './_state-source.js';

export function localStartApiSourceFiles(): string[] {
  const dir = fileURLToPath(new URL('../../../src/cli/commands/local-start-api/', import.meta.url));
  return [
    fileURLToPath(new URL('../../../src/cli/commands/local-start-api.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function localStartApiSourceRelPaths(): string[] {
  const root = fileURLToPath(new URL('../../../', import.meta.url)).split('\\').join('/');
  return localStartApiSourceFiles().map((file) => file.split('\\').join('/').slice(root.length));
}

export function readLocalStartApiSource(): string {
  return localStartApiSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

export function readLocalStartApiSourceWithoutWiring(): string {
  return stripModuleWiring(readLocalStartApiSource());
}
