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
const HELD_FLOOR = 32;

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

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether `code` CALLS `call`: the identifier, word-bounded, followed by `(`,
 * `<` or `.call(`, on a line where it is not being defined (a `function`, or a
 * method whose name starts the line after its modifiers). A site that defines
 * its wait must also call it.
 */
function callsIt(code: string, call: string): boolean {
  const pattern = new RegExp(`(?<![\\w$])${escape(call)}(?:\\.call)?\\s*[(<]`, 'g');
  for (const match of code.matchAll(pattern)) {
    const lineStart = code.lastIndexOf('\n', match.index) + 1;
    const prefix = code.slice(lineStart, match.index);
    const definition = /^\s*(?:(?:export|default|async|function|private|public|protected|static|readonly|\*)\s*)*$/;
    if (!definition.test(prefix)) return true;
  }
  return false;
}

/** Whether `source` has an `it(` / `test(` (or `.each(...)(`) titled exactly `title`. */
function hasTestTitled(source: string, title: string): boolean {
  return ["'", '"', '`'].some((q) =>
    new RegExp(`\\b(?:it|test)(?:\\.each\\b[\\s\\S]*?\\)\\s*)?\\(\\s*${q}${escape(title)}${q}`).test(source)
  );
}

/** Every reason a `held` entry's wait is not backed by the repo. */
function heldProblems(entry: NameHoldEntry): string[] {
  if (entry.kind !== 'held') return [];
  const { site, call, test } = entry.wait;
  const source = readRepoFile(site);
  if (source === undefined) return [`${site} does not exist`];
  const problems: string[] = [];
  if (call.length < 8 || !callsIt(codeOnly(source), call)) {
    problems.push(`${site} does not call "${call}" outside comments, imports and its definition`);
  }
  const testSource = readRepoFile(test.file);
  if (testSource === undefined) return [...problems, `${test.file} does not exist`];
  if (test.title.length < 15) problems.push(`"${test.title}" is shorter than 15 characters`);
  else if (!hasTestTitled(testSource, test.title)) {
    problems.push(`${test.file} has no it()/test() titled "${test.title}"`);
  }
  // A case label is a short arm name of a describe.each / it.each table.
  const label = test.caseLabel;
  if (label !== undefined) {
    if (label.length < 12) problems.push(`"${label}" is shorter than 12 characters`);
    else if (!["'", '"', '`'].some((q) => testSource.includes(`${q}${label}${q}`))) {
      problems.push(`${test.file} has no string literal "${label}"`);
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

    it('reads a title only from it() or test(), never from it.skip / it.todo or a bare string', () => {
      const t = 'waits until the resource is gone after the delete';
      expect(hasTestTitled(`it('${t}', async () => {})`, t)).toBe(true);
      expect(hasTestTitled(`it.each([['a', 1]])('${t}', async () => {})`, t)).toBe(true);
      expect(hasTestTitled(`it.skip('${t}', async () => {})`, t)).toBe(false);
      expect(hasTestTitled(`it.todo('${t}')`, t)).toBe(false);
      expect(hasTestTitled(`const label = '${t}';`, t)).toBe(false);
    });

    it('tells a call from a definition', () => {
      expect(callsIt('async function waitForThing(id: string) {}', 'waitForThing')).toBe(false);
      expect(callsIt('  private async waitForThing(\n    id: string', 'waitForThing')).toBe(false);
      expect(callsIt('  waitForThing(id: string): Promise<void> {', 'waitForThing')).toBe(false);
      expect(callsIt('    await this.waitForThing(id);', 'waitForThing')).toBe(true);
      expect(callsIt('    await waitForThing.call(this, id);', 'waitForThing')).toBe(true);
    });

    it.each<[string, object]>([
      ['a missing site', { site: 'src/provisioning/providers/no-such-file.ts' }],
      ['a call the site lacks', { call: 'noSuchWaitAnywhere' }],
      ['a call named only in an import', { call: 'delete-gone-wait.js' }],
      ['a prefix of the call the site makes', { call: 'waitForGone' }],
      ['a renamed call the site does not make', { call: 'waitForGoneAfterDeleteX' }],
      [
        'a site that only defines the wait',
        { site: 'src/provisioning/delete-gone-wait.ts', call: 'waitForGoneAfterDelete' },
      ],
      ['a missing test file', { test: { ...real.wait.test, file: 'tests/unit/no-such.test.ts' } }],
      ['a title the test lacks', { test: { ...real.wait.test, title: 'no test is titled like this one' } }],
      [
        'a title the test spells only as a prefix of a longer one',
        { test: { ...real.wait.test, title: 'waits through DELETING until DescribeStreamSummary' } },
      ],
      ['a case label the test lacks', { test: { ...real.wait.test, caseLabel: 'no case is labelled like this' } }],
    ])('rejects %s', (_label, over) => {
      expect(heldProblems(withWait(over)).length).toBeGreaterThan(0);
    });
  });
});
