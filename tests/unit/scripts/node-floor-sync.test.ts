import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vite-plus/test';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

/** A literal on purpose: deriving it from `package.json` makes the other assertions tautological. */
const FLOOR = '22.12.0';
const FLOOR_MAJOR = Number(FLOOR.split('.')[0]);
function shortOf(floor: string): string {
  const [major, minor] = floor.split('.');
  return minor === '0' ? major! : `${major}.${minor}`;
}
const FLOOR_SHORT = shortOf(FLOOR);
const FLOOR_SHORT_RE = FLOOR_SHORT.replace('.', String.raw`\.`);
const FLOOR_RE = FLOOR.replace(/\./g, String.raw`\.`);

const OLDEST_EVER_SHIPPED_MAJOR = 18;
/**
 * Enumerations like "Node 20 / 22 / 24" are deliberately unmatched: they read the same as
 * measurements.
 */
// Match only floor claims, so EOL notes and measurements naming an old Node stay legal.
function oldFloorSpellings(majors: ReadonlyArray<number>): ReadonlyArray<RegExp> {
  return majors.flatMap((m) => {
    // `\s+` between tokens because the docs hard-wrap mid-sentence.
    const v = String.raw`v?${m}(?:\.\d+)*(?:\.x)?(?:\s+LTS)?`;
    return [
      String.raw`Node(?:\.js)?\s+${v}\s+(?:or|and)\s+(?:later|higher|newer|up)`,
      String.raw`Node(?:\.js)?\s+${v}\+`,
      String.raw`Node\s+${v}\s+runtime`,
      String.raw`Node\s+${v}\s+\(the\s+(?:runtime|exact\s+floor)`,
      String.raw`v${m}(?:\.\d+)*(?:\.x)?\x60?\s+or\s+(?:later|higher|newer|up)`,
      // Anchored to Node/engines so `Docker >= 20.10` stays legal; `(?!\d)` skips `>=2026` or
      // `>=200`.
      String.raw`(?:Node(?:\.js)?\**|engines)[\s\S]{0,40}>=\s?${v}(?!\d)`,
    ].map((src) => new RegExp(src));
  });
}
const OLD_FLOOR_SPELLINGS = oldFloorSpellings(
  Array.from(
    { length: FLOOR_MAJOR - OLDEST_EVER_SHIPPED_MAJOR },
    (_, i) => OLDEST_EVER_SHIPPED_MAJOR + i
  )
);

const DOCS_STATING_THE_FLOOR: ReadonlyArray<readonly [file: string, statement: RegExp]> = [
  ['README.md', new RegExp(String.raw`Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+later`)],
  [
    '.claude/rules/package-and-release.md',
    new RegExp(String.raw`Node\.js\s+>=\s+${FLOOR_RE}\s+\|\s+the\s+floor\s+for\s+USERS`),
  ],
  ['CONTRIBUTING.md', new RegExp(String.raw`users\s+on\s+Node\.js\s+${FLOOR_SHORT_RE}\s+and\s+later`)],
  [
    'docs/contributing.md',
    new RegExp(String.raw`users\s+on\s+Node\.js\s+${FLOOR_SHORT_RE}\s+and\s+later`),
  ],
  ['docs/getting-started.md', new RegExp(String.raw`\*\*Node\.js\*\*\s+>=\s+${FLOOR_RE}`)],
  ['docs/testing.md', new RegExp(String.raw`Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+higher`)],
  ['tests/benchmark/README.md', new RegExp(String.raw`Node\.js\s+>=\s+${FLOOR_RE}`)],
  [
    'plugins/cdkd-skills/skills/cdkd/SKILL.md',
    new RegExp(String.raw`requires\s+Node\.js\s+${FLOOR_SHORT_RE}\s+or\s+later`),
  ],
];

interface CiWorkflow {
  jobs: Record<
    string,
    {
      strategy?: { matrix?: { 'node-version'?: unknown } };
    }
  >;
}

describe('the published Node.js floor is one value across every surface (#3037)', () => {
  it('the derived spellings are non-vacuous', () => {
    expect(Number.isInteger(FLOOR_MAJOR)).toBe(true);
    expect(FLOOR_MAJOR).toBeGreaterThan(OLDEST_EVER_SHIPPED_MAJOR);
    expect(OLD_FLOOR_SPELLINGS.length).toBeGreaterThan(0);
    expect(shortOf('22.12.0')).toBe('22.12');
    expect(shortOf('24.0.0')).toBe('24');
    expect(DOCS_STATING_THE_FLOOR.map(([file]) => file)).toEqual([
      'README.md',
      '.claude/rules/package-and-release.md',
      'CONTRIBUTING.md',
      'docs/contributing.md',
      'docs/getting-started.md',
      'docs/testing.md',
      'tests/benchmark/README.md',
      'plugins/cdkd-skills/skills/cdkd/SKILL.md',
    ]);
  });

  it('the retired-spelling generator fires on floor claims and not on notes about a version', () => {
    const patterns = oldFloorSpellings([20]);
    const fires = (text: string): boolean => patterns.some((p) => p.test(text));
    for (const claim of [
      'Node.js 20 or later',
      'Node 20+',
      'Node.js 20.19 and later',
      'Node.js 20.x or later',
      'Node.js v20 or later',
      'Node v20+',
      'Node 20 LTS or later',
      'Node.js 20 or newer',
      'Node 20 or up',
      'Node.js 20+',
      'runs on v20.x or later',
      'must report `v20.19.0` or higher',
      'with a Node 20 runtime target',
      'on Node 20.19 (the exact floor) and 24',
      'Node 20 (the runtime cdkd ships to users)',
      'engines >= 20.0.0',
      'engines\n  declares `>=20`',
    ]) {
      expect(fires(claim), `"${claim}" is a floor claim and must fire`).toBe(true);
    }
    for (const note of [
      'Node.js 20 is past end of life',
      'Node 20 or earlier is past end of life and no longer supported',
      'On Node 20 / 22 the runtime swallows it silently',
      'measured >= 2026-09-14',
      'across >= 200 fixtures',
      'the nodejs20.x Lambda runtime',
      'Docker >= 20.10 for --add-host',
    ]) {
      expect(fires(note), `"${note}" claims no floor and must not fire`).toBe(false);
    }
  });

  it.each(DOCS_STATING_THE_FLOOR)(
    '%s: the retired-spelling generator would catch its CURRENT floor sentence at the next bump',
    (doc, statement) => {
      const sentence = read(doc).match(statement)?.[0] ?? '';
      expect(sentence, `${doc} has no floor sentence to probe`).not.toBe('');
      expect(
        oldFloorSpellings([FLOOR_MAJOR]).some((p) => p.test(sentence)),
        `${doc}: "${sentence}" would survive the next bump`
      ).toBe(true);
    }
  );

  it('package.json engines.node is exactly the floor as a >= range', () => {
    const pkg = JSON.parse(read('package.json')) as { engines?: { node?: string } };
    expect(pkg.engines?.node).toBe(`>=${FLOOR}`);
  });

  it('vite.config.ts packs for the floor major, stated exactly once', () => {
    const matches = [...read('vite.config.ts').matchAll(/target:\s*'node(\d+)'/g)];
    expect(matches.map((m) => m[0])).toEqual([`target: 'node${FLOOR_MAJOR}'`]);
  });

  it('the runtime-compat matrix smokes the EXACT floor first, the dev pin too, and nothing below the floor', () => {
    const ci = parseYaml(read('.github/workflows/ci.yml')) as CiWorkflow;
    const rows = ci.jobs['runtime-compat']?.strategy?.matrix?.['node-version'];
    expect(Array.isArray(rows)).toBe(true);
    // Require quoted strings: YAML parses an unquoted 22.10 as the float 22.1.
    for (const row of rows as unknown[]) {
      expect(typeof row, `non-string matrix row ${String(row)}`).toBe('string');
      expect(row as string).toMatch(/^\d+(\.\d+)?$/);
    }
    const versions = rows as string[];
    expect(versions[0]).toBe(FLOOR_SHORT);
    const majors = versions.map((v) => Number(v.split('.')[0]));
    expect(Math.min(...majors)).toBe(FLOOR_MAJOR);
    expect(majors.every((m) => m >= FLOOR_MAJOR)).toBe(true);
    const devPinMajor = Number(read('.node-version').trim().split('.')[0]);
    expect(majors).toContain(devPinMajor);
  });

  it("ci.yml's required-check comment names the floor row as its expanded-name example", () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toContain(`runtime-compat (${FLOOR_SHORT})`);
    expect(ci).not.toMatch(
      new RegExp(String.raw`runtime-compat \((?!${FLOOR_SHORT_RE}\))[\d.]+\)`)
    );
  });

  it.each(DOCS_STATING_THE_FLOOR)('%s states the floor and no older one', (rel, statement) => {
    const text = read(rel);
    expect(text, `${rel} no longer carries its floor statement ${statement}`).toMatch(statement);
    for (const old of OLD_FLOOR_SPELLINGS) {
      expect(text, `${rel} still says ${old}`).not.toMatch(old);
    }
  });
});
