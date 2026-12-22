import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = join(__dirname, '..', '..', '..', 'dist');

/** Must match `pack.entry` in vite.config.ts. */
const ENTRY_CHUNKS = ['cli.js', 'index.js'];

const distMissing = !existsSync(join(distDir, 'cli.js'));
const skipUnbuilt = distMissing && !process.env['CDKD_EXPECT_DIST'];

const ENTRY_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/(cli|index)\.js["']/g;

describe('dist chunk graph (issue #6601)', () => {
  it.skipIf(skipUnbuilt)('no non-entry chunk imports an entry chunk', () => {
    expect(distMissing, 'CDKD_EXPECT_DIST is set but dist/cli.js is absent').toBe(false);
    const files = readdirSync(distDir).filter((name) => name.endsWith('.js'));
    for (const entry of ENTRY_CHUNKS) expect(files).toContain(entry);
    const chunks = files.filter((name) => !ENTRY_CHUNKS.includes(name));
    expect(chunks.length).toBeGreaterThan(10);

    const offenders: string[] = [];
    for (const chunk of chunks) {
      const source = readFileSync(join(distDir, chunk), 'utf8');
      for (const match of source.matchAll(ENTRY_IMPORT)) {
        offenders.push(`${chunk} imports ./${match[1]}.js`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
