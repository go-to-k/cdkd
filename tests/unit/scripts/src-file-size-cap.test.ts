import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

/** If this fails, split the file into `<stem>.ts` plus `<stem>/` modules; do not add an exemption. */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const MAX_SRC_FILE_LINES = 1000;

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...srcFiles(path));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.generated.ts')
    ) {
      out.push(relative(repoRoot, path).split('\\').join('/'));
    }
  }
  return out;
}

function lineCount(file: string): number {
  return readFileSync(join(repoRoot, file), 'utf8').split('\n').length - 1;
}


describe('src file size cap', () => {
  it('no src file exceeds the cap', () => {
    const files = srcFiles(join(repoRoot, 'src'));
    expect(files.length).toBeGreaterThan(500);
    const offenders = files
      .map((file) => ({ file, lines: lineCount(file) }))
      .filter(({ lines }) => lines > MAX_SRC_FILE_LINES)
      .map(({ file, lines }) => `${file} (${lines} lines)`);
    expect(
      offenders,
      `split these files to ${MAX_SRC_FILE_LINES} lines or fewer`
    ).toEqual([]);
  });


});
