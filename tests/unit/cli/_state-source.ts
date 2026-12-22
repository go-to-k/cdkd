import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function stateSourceFiles(): string[] {
  const dir = fileURLToPath(new URL('../../../src/cli/commands/state/', import.meta.url));
  return [
    fileURLToPath(new URL('../../../src/cli/commands/state.ts', import.meta.url)),
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function stateSourceRelPaths(): string[] {
  const root = fileURLToPath(new URL('../../../', import.meta.url)).split('\\').join('/');
  return stateSourceFiles().map((file) => file.split('\\').join('/').slice(root.length));
}

export function readStateSource(): string {
  return stateSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}

export function readStateSourceWithoutWiring(): string {
  return stripModuleWiring(readStateSource());
}

/**
 * Renaming statements (`as`) are deliberately kept: calls through an alias would escape a
 * bare-name count.
 */
export function stripModuleWiring(source: string): string {
  return source.replace(
    /^(?:import\s|export\s+(?:type\s+)?\{)[^;]*?\sfrom\s+'[^'\n]+';[ \t]*\n/gm,
    (statement) => (/\bas\b/.test(statement) ? statement : '')
  );
}
