import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { stripModuleWiring } from './_state-source.js';

export function localRunTaskSourceFiles(): string[] {
  const dir = fileURLToPath(new URL('../../../src/cli/commands/local-run-task/', import.meta.url));
  return [
    fileURLToPath(new URL('../../../src/cli/commands/local-run-task.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function localRunTaskSourceRelPaths(): string[] {
  const root = fileURLToPath(new URL('../../../', import.meta.url)).split('\\').join('/');
  return localRunTaskSourceFiles().map((file) => file.split('\\').join('/').slice(root.length));
}

/** For PRESENCE checks only: the join order is not run order. */
export function readLocalRunTaskSource(): string {
  return localRunTaskSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

export function readLocalRunTaskSourceWithoutWiring(): string {
  return stripModuleWiring(readLocalRunTaskSource());
}
