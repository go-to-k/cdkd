import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCRUB_SOURCE_FILE_FLOOR = 21;

/** `dir` must end in `/`. */
export function entryAndModules(entry: string, dir: string): string[] {
  return [
    entry,
    ...readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => name.split('\\').join('/'))
      .sort()
      .map((name) => `${dir}${name}`),
  ];
}

export function scrubSourceFiles(): string[] {
  const files = entryAndModules(
    fileURLToPath(new URL('../../../src/cli/commands/scrub.ts', import.meta.url)),
    fileURLToPath(new URL('../../../src/cli/commands/scrub/', import.meta.url))
  );
  if (files.length < SCRUB_SOURCE_FILE_FLOOR) {
    throw new Error(
      `the scrub source read listed ${files.length} file(s), fewer than ` +
        `${SCRUB_SOURCE_FILE_FLOOR}: it stopped seeing src/cli/commands/scrub/`
    );
  }
  return files;
}

export function scrubSourcePaths(): string[] {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  return scrubSourceFiles().map((file) => file.slice(root.length));
}

export function readScrubSource(): string {
  return scrubSourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}
