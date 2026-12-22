import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { oxSlug, stripFences } from '../../ox-slug.js';

const ROOT = join(import.meta.dirname, '../../..');
const PAGE = join(ROOT, 'docs/troubleshooting.md');

function headings(src: string): Array<{ depth: number; text: string }> {
  const out: Array<{ depth: number; text: string }> = [];
  for (const line of stripFences(src).split('\n')) {
    const m = /^(#{2,3}) (.+)$/.exec(line);
    if (!m) continue;
    const text = m[2]!.trim();
    if (text === 'Contents') continue;
    out.push({ depth: m[1]!.length, text });
  }
  return out;
}

const label = (heading: string): string => heading.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

function expectedBlock(src: string): string {
  const lines = headings(src).map(
    ({ depth, text }) => `${depth === 2 ? '- ' : '  - '}[${label(text)}](#${oxSlug(text)})`
  );
  return ['## Contents', '', ...lines].join('\n');
}

describe('docs/troubleshooting.md contents index', () => {
  const src = readFileSync(PAGE, 'utf8');

  it('has a Contents index', () => {
    expect(src).toContain('\n## Contents\n');
  });

  it('lists every H2 and H3 in document order, with resolvable slugs', () => {
    const start = src.indexOf('## Contents');
    expect(start).toBeGreaterThan(-1);
    const rest = src.slice(start);
    const end = rest.search(/\n## (?!Contents)/);
    const actual = rest.slice(0, end === -1 ? undefined : end).trimEnd();

    const expected = expectedBlock(src);
    if (actual !== expected) {
      console.error(`\nExpected Contents block:\n\n${expected}\n`);
    }
    expect(actual).toBe(expected);
  });

  it('is not vacuous — the page really does carry many headings', () => {
    expect(headings(src).length).toBeGreaterThanOrEqual(30);
  });
});
