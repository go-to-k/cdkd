import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { entryAndModules } from './_scrub-source.js';

export const DESTROY_SOURCE_FILE_FLOOR = 4;

export function destroySourceFiles(): string[] {
  const files = entryAndModules(
    fileURLToPath(new URL('../../../src/cli/commands/destroy.ts', import.meta.url)),
    fileURLToPath(new URL('../../../src/cli/commands/destroy/', import.meta.url))
  );
  if (files.length < DESTROY_SOURCE_FILE_FLOOR) {
    throw new Error(
      `the destroy source read listed ${files.length} file(s), fewer than ` +
        `${DESTROY_SOURCE_FILE_FLOOR}: it stopped seeing src/cli/commands/destroy/`
    );
  }
  return files;
}

export function readDestroySource(): string {
  return destroySourceFiles()
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
}
