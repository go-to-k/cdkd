import { readFileSync } from 'node:fs';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { readResolverFamily } from '../_resolver-family.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const UNIT_DEPLOYMENT = join(REPO_ROOT, 'tests/unit/deployment');

const MIN_ENTRIES = 15;
const MIN_TEST_FILES = 10;

const setEntriesOf = (src: string, name: string): string[] => {
  const start = src.indexOf(`const ${name} = new Set<string>([`);
  if (start === -1) return [];
  const end = src.indexOf('])', start);
  if (end === -1) return [];
  const body = src.slice(start, end);
  return [...body.matchAll(/'(AWS::[^']+)'/g)].map((m) => m[1]!);
};

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
};

describe('REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE entries are pinned by a unit test', () => {
  const entries = setEntriesOf(readResolverFamily(), 'REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE');
  it('every entry is named by a file under tests/unit/deployment/', () => {
    expect(entries.length).toBeGreaterThanOrEqual(7);
    const corpus = walk(UNIT_DEPLOYMENT)
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    expect(entries.filter((t) => !corpus.includes(t))).toEqual([]);
  });
});

describe('REF_RETURNS_SEGMENT_AFTER_PIPE entries are pinned by a unit test', () => {
  const entries = setEntriesOf(
    readResolverFamily(),
    'REF_RETURNS_SEGMENT_AFTER_PIPE',
  );
  const testFiles = walk(UNIT_DEPLOYMENT);

  it('parses the Set and finds the deployment unit tests', () => {
    expect(entries.length, 'REF_RETURNS_SEGMENT_AFTER_PIPE parsed as empty or tiny — the declaration shape changed').toBeGreaterThanOrEqual(
      MIN_ENTRIES,
    );
    expect(testFiles.length).toBeGreaterThanOrEqual(MIN_TEST_FILES);
  });

  it('every entry is named by a file under tests/unit/deployment/', () => {
    const corpus = testFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
    const missing = entries.filter((t) => !corpus.includes(t));
    expect(
      missing,
      [
        'These types are in REF_RETURNS_SEGMENT_AFTER_PIPE with no unit test naming them:',
        ...missing.map((t) => `  ${t}`),
        '',
        'Pin each one with a case under tests/unit/deployment/ asserting the Ref',
        'resolves to the segment AFTER the pipe — and audit the whole service',
        'family while you are there, which no test can do for you.',
      ].join('\n'),
    ).toEqual([]);
  });
});
