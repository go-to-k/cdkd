import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const ROOT = resolve(import.meta.dirname, '../../..');
const DOCS = join(ROOT, 'docs');

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return entry.endsWith('.md') ? [full] : [];
  });

/**
 * Consume any escape pair (in `\\|` the pipe is live). Keep in step with `cellCount` in
 * build-scenario-coverage-matrix.test.ts.
 */
const cellCount = (line: string): number =>
  line.trim().replace(/^\||\|$/g, '').replace(/\\[\s\S]/g, ' ').split('|').length;

interface Ragged {
  file: string;
  line: number;
  cells: number;
  header: number;
  text: string;
}

interface ScanResult {
  ragged: Ragged[];
  rowsExamined: number;
}

const scan = (markdown: string, file: string): ScanResult => {
  const out: Ragged[] = [];
  let rowsExamined = 0;
  let fence: string | null = null;
  let header: number | null = null;
  let lineNo = 0;
  for (const line of markdown.split('\n')) {
    lineNo += 1;
    // A closing fence has no info string; treating an opener as a closer desyncs the tracker.
    const fenceMark = /^ {0,3}(```+|~~~+)/.exec(line);
    if (fence !== null) {
      const closer = /^ {0,3}(```+|~~~+)\s*$/.exec(line);
      if (closer && closer[1]![0] === fence[0] && closer[1]!.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceMark) {
      fence = fenceMark[1]!;
      header = null;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      rowsExamined += 1;
      const cells = cellCount(line);
      if (header === null) header = cells;
      else if (cells !== header) {
        out.push({ file, line: lineNo, cells, header, text: line.trim().slice(0, 80) });
      }
    } else {
      header = null;
    }
  }
  return { ragged: out, rowsExamined };
};

describe('published docs tables', () => {
  const files = walk(DOCS);
  const scanned = files.map((f) => scan(readFileSync(f, 'utf8'), relative(DOCS, f)));

  it('still SEES its input — fences recursion, then floors what the scan examined', () => {
    const subdirs = readdirSync(DOCS).filter(
      (e) => e !== '_site' && statSync(join(DOCS, e)).isDirectory()
    );
    // `> 1`, not `> 0`: with one subdirectory, recursing into only the first looks like a full
    // walk.
    expect(
      subdirs.length,
      `docs/ has ${subdirs.length} subdirectory(ies) — this fence needs at least 2 to discriminate`
    ).toBeGreaterThan(1);
    const reached = new Set(files.map((f) => relative(DOCS, f).split(sep)[0]));
    for (const d of subdirs) {
      expect(reached, `the walk never reached docs/${d}/`).toContain(d);
    }

    expect(files.length).toBeGreaterThan(64);
    expect(scanned.reduce((n, r) => n + r.rowsExamined, 0)).toBeGreaterThan(2400);
  });

  it.each([
    ['| a | b | c |\n| --- | --- | --- |\n| 1 | 2 |', 1],
    ['| a | b |\n| --- | --- |\n| 1 | 2 | 3 |', 1],
    ['| a | b |\n| --- | --- |\n| 1 | x \\| y |', 0],
    ['| a | b |\n| --- | --- |\n| 1 | x \\\\| y |', 1],
    ['| a | b |\n| --- | --- |\n| 1 | x \\n y |', 0],
    ['| a | b |\n| --- | --- |\n| 1 | `x|y` |', 1],
    // Two differing rows: a lone row becomes its own header and compares against nothing.
    ['```text\n| a | b |\n| c |\n```', 0],
    ['| a | b |\n| --- | --- |\n| 1 | 2 |\n```text\n| x |\n```', 0],
    // Keep two differing rows after the inner marker, or a tracker that treats it as a closer
    // still passes.
    ['```markdown\n| a | b |\n```ts\n| 1 |\n| 2 | 3 |\n```', 0],
    ['| a | b |\n| --- | --- |\n| 1 | 2 |\n```text\nx\n```\n| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |', 0],
    ['| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| a | b | c |\n| --- | --- | --- |\n| 1 | 2 | 3 |', 0],
  ])('discriminates a ragged row from its look-alikes (%#)', (markdown, expected) => {
    expect(scan(markdown as string, 'x.md').ragged).toHaveLength(expected as number);
  });

  it('has no row whose cell count differs from its header', () => {
    const ragged = scanned.flatMap((r) => r.ragged);
    expect(
      ragged.map((r) => `docs/${r.file}:${r.line} has ${r.cells} cells, header has ${r.header}`)
    ).toEqual([]);
  });

  it('reaches the page that used to be excluded, and EXAMINES its rows', () => {
    const i = files.findIndex((f) => relative(DOCS, f) === 'scenario-coverage.md');
    expect(i, 'scenario-coverage.md is not in the scanned set').toBeGreaterThanOrEqual(0);
    expect(scanned[i]!.rowsExamined).toBeGreaterThan(80);
  });
});
