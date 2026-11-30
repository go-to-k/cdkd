import { describe, it, expect } from 'vite-plus/test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { DELETE_BLOCKER_INVENTORY } from '../../../src/provisioning/delete-blocker-inventory.js';
import {
  DELETE_NAME_HOLD,
  UNAUDITED_NAME_HOLD_TYPES,
  type NameHoldEntry,
} from '../../../src/provisioning/delete-name-hold-inventory.js';

/**
 * Issue #7424: every SDK-provider type says whether its delete leaves the
 * resource holding its name, and each `held` type's wait is backed by its
 * site and a unit test. The type set is `DELETE_BLOCKER_INVENTORY`'s, which
 * `delete-blocker-inventory.test.ts` binds to the registered SDK providers.
 */

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Literals, never derived from the lists: they move only by an edit a reviewer sees. */
const UNAUDITED_COUNT = 0;
const HELD_FLOOR = 31;

function readRepoFile(path: string): string | undefined {
  const full = join(repoRoot, path);
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
}

/** `source` without comments and import statements (as delete-blocker-inventory.test.ts). */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\s\/\/[^'"`\n]*$/gm, '')
    .replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');
}

/** Every reason a `held` entry's wait is not backed by the repo. */
function heldProblems(entry: NameHoldEntry): string[] {
  if (entry.kind !== 'held') return [];
  const { site, call, test } = entry.wait;
  const source = readRepoFile(site);
  if (source === undefined) return [`${site} does not exist`];
  const problems: string[] = [];
  if (call.length < 8 || !codeOnly(source).includes(call)) {
    problems.push(`${site} lacks "${call}" outside comments and imports`);
  }
  const testSource = readRepoFile(test.file);
  if (testSource === undefined) return [...problems, `${test.file} does not exist`];
  // A short needle would match by accident; a case label is a short arm name.
  for (const [needle, min] of [[test.title, 15], [test.caseLabel, 12]] as const) {
    if (needle === undefined) continue;
    if (needle.length < min) problems.push(`"${needle}" is shorter than ${min} characters`);
    else if (!['\'', '"', '`'].some((q) => testSource.includes(`${q}${needle}${q}`))) {
      problems.push(`${test.file} has no string literal "${needle}"`);
    }
  }
  return problems;
}

const entries = Object.entries(DELETE_NAME_HOLD);
const ofKind = (kind: NameHoldEntry['kind']) => entries.filter(([, e]) => e.kind === kind);

describe('delete name-hold inventory (#7424)', () => {
  it('sees every entry shape it checks', () => {
    // A parse that saw nothing would pass every per-entry check vacuously.
    expect(DELETE_BLOCKER_INVENTORY.length).toBeGreaterThanOrEqual(140);
    expect(ofKind('held').length).toBeGreaterThanOrEqual(HELD_FLOOR);
    expect(ofKind('released').length).toBeGreaterThanOrEqual(50);
    expect(ofKind('unnamed').length).toBeGreaterThanOrEqual(40);
    expect(ofKind('covered').length).toBeGreaterThanOrEqual(4);
    expect(ofKind('held').some(([, e]) => e.kind === 'held' && e.wait.test.caseLabel)).toBe(true);
  });

  it('answers for exactly the SDK-provider types of the delete-blocker inventory', () => {
    const answered = [...Object.keys(DELETE_NAME_HOLD), ...UNAUDITED_NAME_HOLD_TYPES];
    expect(
      answered.filter((t, i) => answered.indexOf(t) !== i),
      'a type is both answered and unaudited'
    ).toEqual([]);
    const expected = DELETE_BLOCKER_INVENTORY.map((r) => r.type);
    expect(
      expected.filter((t) => !answered.includes(t)).sort(),
      'an SDK-provider type does not say whether its delete leaves the name held: add its ' +
        'DELETE_NAME_HOLD entry (src/provisioning/delete-name-hold-inventory.ts)'
    ).toEqual([]);
    expect(
      answered.filter((t) => !expected.includes(t)).sort(),
      'an entry names a type with no SDK provider'
    ).toEqual([]);
  });

  it('keeps the unaudited list shrink-only', () => {
    expect(
      UNAUDITED_NAME_HOLD_TYPES.length,
      'settle a type instead of adding it; after settling one, lower UNAUDITED_COUNT'
    ).toBe(UNAUDITED_COUNT);
  });

  it('cites evidence for every entry, and names what covers each covered hold', () => {
    expect(
      entries.filter(([, e]) => !/^(https:\/\/\S+|measured\b)/.test(e.evidence) || e.evidence.length < 40).map(([t]) => t)
    ).toEqual([]);
    expect(ofKind('covered').filter(([, e]) => e.kind === 'covered' && e.by.trim().length < 20).map(([t]) => t)).toEqual([]);
  });

  it('backs every held entry with its wait site and unit test', () => {
    expect(entries.flatMap(([type, e]) => heldProblems(e).map((p) => `${type}: ${p}`))).toEqual([]);
  });

  describe('the check rejects what it guards against', () => {
    const real = DELETE_NAME_HOLD['AWS::Kinesis::Stream'];
    if (real?.kind !== 'held') throw new Error('AWS::Kinesis::Stream is expected to be held');
    const withWait = (over: object): NameHoldEntry => ({ ...real, wait: { ...real.wait, ...over } });

    it('accepts a real held entry', () => {
      expect(heldProblems(real)).toEqual([]);
    });

    it.each<[string, object]>([
      ['a missing site', { site: 'src/provisioning/providers/no-such-file.ts' }],
      ['a call the site lacks', { call: 'noSuchWaitAnywhere' }],
      ['a call named only in an import', { call: 'delete-gone-wait.js' }],
      ['a missing test file', { test: { ...real.wait.test, file: 'tests/unit/no-such.test.ts' } }],
      ['a title the test lacks', { test: { ...real.wait.test, title: 'no test is titled like this one' } }],
      [
        'a title the test spells only as a prefix of a longer one',
        { test: { ...real.wait.test, title: 'waits through DELETING until DescribeStreamSummary' } },
      ],
    ])('rejects %s', (_label, over) => {
      expect(heldProblems(withWait(over)).length).toBeGreaterThan(0);
    });
  });
});
