/**
 * Two values of any kind in one create-only property, over records the last cdkd before held
 * references were resolved wrote (`_held-reference-pairs.jsonl`, with what that cdkd then does).
 * An unchanged template replaces nothing, whatever text AWS holds; a real move later is sent. A
 * parameter that no longer spells the reference AWS holds is a change, even one with its value.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { kms, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { FORMS, keyOf, pairTemplate, SAMPLE, type Moved, type Pair } from './_held-reference-pairs.js';
import { World } from './_held-reference-world.js';

interface MainRow {
  states: Record<string, Bag>;
  live: Record<string, Bag>;
  /** Whether the older `cdkd diff` shows a change of the unchanged template. */
  shown: boolean;
  /** Whether the older cdkd replaces the resource on each move that the row can make. */
  replaces: Record<'a' | 'b', boolean> & Partial<Record<Moved, boolean>>;
}
const [common, ...rows] = readFileSync(
  new URL('./_held-reference-pairs.jsonl', import.meta.url),
  'utf8'
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line)) as [Bag, ...MainRow[]];

/** What only the first deploy says. */
const UPGRADE = /did not record which|AWS (?:may hold|holds) the text/;
const HIDDEN: readonly string[] = ['secret', 'secure', 'ssmSecure'];
/** State records a value that another part still reads as that reference: nothing tells an edit. */
const stillHeld = (p: Pair): boolean => p.a === p.b && HIDDEN.includes(p.a);
const isAnswer = (kind: string): boolean => kind === 'noEcho' || kind === 'response';
const LEFT = /cdkd leaves the resource as it is/;
const unreported = (p: Pair): string[] => (p.reported ? [] : [keyOf(p)]);
/** Secret text built with a custom resource's answer is recorded masked, and never compared. */
const unprovable = (p: Pair, moved: 'a' | 'b'): boolean =>
  /^joined (?:name )?with the base64/.test(p.form) && p[moved] === 'response';

async function fresh(p: Pair, moved: Moved): Promise<Bag | undefined> {
  const w = new World(unreported(p));
  expect(await w.deploy(pairTemplate(w.nested.bind(w), p, moved))).toBeUndefined();
  return w.live.get('F');
}

/** The stack as the older cdkd left it. */
function worldOf(p: Pair, main: MainRow): World {
  const w = new World(unreported(p));
  for (const [stackName, state] of Object.entries(structuredClone(main.states))) {
    w.states.set(stackName, { ...structuredClone(common), stackName, ...state } as never);
  }
  for (const [id, props] of Object.entries(structuredClone(main.live))) w.live.set(id, props);
  return w;
}

beforeEach(resetDoubles);

it('has a record for each row', () => {
  expect(rows).toHaveLength(SAMPLE.length);
  expect(rows.filter((r) => r.replaces.a).length).toBeGreaterThan(100);
});

describe.each(Object.keys(FORMS))('%s', (form) => {
  const own = SAMPLE.flatMap((p, at) => (p.form === form ? [[p, rows[at]!] as const] : []));
  const label = (p: Pair): string =>
    `${p.a} and ${p.b} in ${p.level}, reported ${p.reported}, key ${p.usable}`;

  it.each(own.map(([p, main]) => [label(p), p, main] as const))('%s', async (_label, p, main) => {
    kms.usable = p.usable;
    const right = await fresh(p, '');
    for (const moved of ['a', 'b'] as const) {
      const w = worldOf(p, main);
      const said: string[] = [];
      const run = async (to: Moved): Promise<{ shown: boolean; ops: string[] }> => {
        const template = pairTemplate(w.nested.bind(w), p, to);
        const shown = (await w.diff(template)).changed.some((id) => id.endsWith('/F'));
        expect(await w.deploy(template)).toBeUndefined();
        said.push(...logged.warn.filter((line) => /\bF\b|\bParameters\b/.test(line)));
        return { shown, ops: w.sent.filter((s) => s.id === 'F').map((s) => s.op) };
      };
      for (let again = 0; again < 2; again++) {
        const { shown, ops } = await run('');
        expect(ops).toEqual([]);
        if (!main.shown) expect(shown).toBe(false);
        if (again === 0 && JSON.stringify(main.live['F']).includes('{{resolve:')) {
          expect(said.join('\n')).toMatch(/AWS (?:may hold|holds) the text/);
        }
        if (again > 0) expect(logged.warn.join('\n')).not.toMatch(UPGRADE);
      }
      const isRight = JSON.stringify(w.live.get('F')) === JSON.stringify(right);
      // Nothing in the record of a nested stack that does not run tells the text from the value.
      if (!isRight && p.level !== 'a child with a default') expect(said).not.toEqual([]);

      const { shown, ops } = await run(moved);
      // The plan names a replacement for another secret, in a nested stack too.
      if (ops.length > 0 && HIDDEN.includes(p[moved]) && ![p.a, p.b].some(isAnswer)) {
        expect(shown).toBe(true);
      }
      if (main.replaces[moved] && !unprovable(p, moved)) expect(ops).toContain('create');
      if (main.replaces[moved] && ops.length === 0) expect(said).not.toEqual([]);
      if (ops.length > 0) expect(w.live.get('F')).toEqual(await fresh(p, moved));
    }
  });

  const edits = own.flatMap(([p, main]) =>
    (['a literal', 'a twin', 'b literal', 'b twin'] as const).flatMap((moved) =>
      main.replaces[moved] === undefined || stillHeld(p) ? [] : [[`${label(p)}: ${moved}`, p, main, moved] as const]
    )
  );
  it.each(edits)('%s with the same value', async (_label, p, main, moved) => {
    kms.usable = p.usable;
    const right = await fresh(p, moved);
    const w = worldOf(p, main);
    const template = pairTemplate(w.nested.bind(w), p, moved);
    const sent = (): string[] => w.sent.filter((s) => s.id === 'F').map((s) => s.op);
    const { changed } = await w.diff(template);
    expect(await w.deploy(template)).toBeUndefined();
    if (main.replaces[moved]) {
      // Only the readback tells a changed text that holds a NoEcho value.
      if (p.level === 'the stack' && ![p.a, p.b].includes('noEcho')) expect(changed).toEqual(['R/F']);
      expect(sent()).toContain('create');
      expect(w.live.get('F')).toEqual(right);
      expect(logged.warn.join('\n')).not.toMatch(LEFT);
    }
    expect(await w.deploy(template)).toBeUndefined();
    expect(sent()).toEqual([]);

    const later = worldOf(p, main);
    expect(await later.deploy(pairTemplate(later.nested.bind(later), p, ''))).toBeUndefined();
    const warned = logged.warn.join('\n');
    expect(await later.deploy(pairTemplate(later.nested.bind(later), p, moved))).toBeUndefined();
    // The first deploy says what such an edit does later: it may delete the resource.
    if (!LEFT.test(warned)) return;
    const replaces = later.sent.some((s) => s.id === 'F' && s.op === 'create');
    const secrets = [p.a, p.b].filter((kind) => HIDDEN.includes(kind));
    if (secrets.length > 0) {
      expect(warned).toContain('A later deploy replaces the resource if a parameter that holds a secret');
      if (HIDDEN.includes(p[moved.startsWith('a') ? 'a' : 'b'])) expect(replaces).toBe(true);
    } else if (warned.includes('A later deploy does not replace it')) {
      expect(replaces).toBe(false);
    } else {
      expect(warned).toContain('A later deploy can replace the resource');
      expect([p.a, p.b].some(isAnswer)).toBe(true);
    }
  });
});
