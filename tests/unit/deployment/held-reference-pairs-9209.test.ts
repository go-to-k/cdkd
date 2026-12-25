/**
 * Two values of any kind in one create-only property, over records the last cdkd before held
 * references were resolved wrote (`_held-reference-pairs.jsonl`, with what that cdkd then does).
 * An unchanged template replaces nothing, whatever text AWS holds; a real move later is sent.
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
  /** Whether the older cdkd replaces the resource when the first or the second value moves. */
  replaces: Record<'a' | 'b', boolean>;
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
const unreported = (p: Pair): string[] => (p.reported ? [] : [keyOf(p)]);
/** Secret text built with a custom resource's answer is recorded masked, and never compared. */
const unprovable = (p: Pair, moved: 'a' | 'b'): boolean =>
  /^joined (?:name )?with the base64/.test(p.form) && p[moved] === 'response';

async function fresh(p: Pair, moved: Moved): Promise<Bag | undefined> {
  const w = new World(unreported(p));
  expect(await w.deploy(pairTemplate(w.nested.bind(w), p, moved))).toBeUndefined();
  return w.live.get('F');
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
      const w = new World(unreported(p));
      for (const [stackName, state] of Object.entries(structuredClone(main.states))) {
        w.states.set(stackName, { ...structuredClone(common), stackName, ...state } as never);
      }
      for (const [id, props] of Object.entries(structuredClone(main.live))) w.live.set(id, props);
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
        if (again > 0) expect(logged.warn.join('\n')).not.toMatch(UPGRADE);
      }
      const isRight = JSON.stringify(w.live.get('F')) === JSON.stringify(right);
      // Nothing in the record of a nested stack that does not run tells the text from the value.
      if (!isRight && p.level !== 'a child with a default') expect(said).not.toEqual([]);

      const { ops } = await run(moved);
      if (main.replaces[moved] && !unprovable(p, moved)) expect(ops).toContain('create');
      if (main.replaces[moved] && ops.length === 0) expect(said).not.toEqual([]);
      if (ops.length > 0) expect(w.live.get('F')).toEqual(await fresh(p, moved));
    }
  });
});
