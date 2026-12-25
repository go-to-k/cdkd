/**
 * Every way to write a held reference in one create-only property, at every distance, over records
 * the last cdkd before held references were resolved wrote (`_held-reference-levels.jsonl`, with
 * what that cdkd then does). An unchanged template replaces nothing and sends nothing that cdkd
 * would not, `cdkd diff` agrees, and the text that stays at AWS is reported once.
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

import { aws, kms, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import {
  FORMS,
  IN_PLACE,
  levelTemplate,
  SAMPLE,
  THROUGH_AN_OUTPUT,
  type Move,
  type Row,
} from './_held-reference-levels.js';
import { World } from './_held-reference-world.js';

interface MainRow {
  states: Record<string, Bag>;
  live: Record<string, Bag>;
  /** Whether the older `cdkd diff` shows a change of the unchanged template. */
  shown: boolean;
  /** It cannot read the masked output of a nested stack that does not run, as any cdkd. */
  fails?: true;
  /** What the older cdkd sends for each edit, or `failed`, after two deploys of the unchanged template. */
  edits: Record<Exclude<Move, 'same'>, string>;
}
const [common, ...rows] = readFileSync(
  new URL('./_held-reference-levels.jsonl', import.meta.url),
  'utf8'
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line)) as [Bag, ...MainRow[]];

const HOLDS = /AWS (?:may hold|holds) the text/;
const unreported = (row: Row): string[] => (row.reported ? [] : [FORMS[row.form]![1]]);

/** The stack as the older cdkd left it. */
function worldOf(row: Row, main: MainRow): World {
  const w = new World(unreported(row));
  for (const [stackName, state] of Object.entries(structuredClone(main.states))) {
    w.states.set(stackName, { ...structuredClone(common), stackName, ...state } as never);
  }
  for (const [id, props] of Object.entries(structuredClone(main.live))) w.live.set(id, props);
  return w;
}

async function step(w: World, row: Row, main: MainRow, move: Move) {
  const template = levelTemplate(w.nested.bind(w), row, move);
  const shown = (await w.diff(template)).changed.some((id) => id.endsWith('/F'));
  const failure = await w.deploy(template, { forceStatefulRecreation: true });
  if (main.fails !== true && (move === 'same' || main.edits[move] !== 'failed')) expect(failure).toBeUndefined();
  return {
    failed: failure !== undefined,
    shown,
    ops: w.sent.filter((s) => s.id === 'F').map((s) => s.op),
    said: logged.warn.filter((line) => HOLDS.test(line)),
  };
}

async function fresh(row: Row, move: Move): Promise<Bag | undefined> {
  const w = new World(unreported(row));
  expect(await w.deploy(levelTemplate(w.nested.bind(w), row, move))).toBeUndefined();
  return w.live.get('F');
}

beforeEach(() => {
  resetDoubles();
  Object.assign(aws.secret, { twin: aws.secret.long });
});

it('has a record for each row', () => {
  expect(rows).toHaveLength(SAMPLE.length);
  expect(rows.filter((row) => JSON.stringify(row.live).includes('{{resolve:')).length).toBeGreaterThan(100);
});

describe.each(Object.keys(FORMS))('%s', (form) => {
  const own = SAMPLE.flatMap((row, at) =>
    row.form === form
      ? [
          [
            `${row.text} ${row.level}, reported ${row.reported}, key ${row.usable}`,
            row,
            rows[at]!,
          ] as const,
        ]
      : []
  );

  it.each(own)('%s: unchanged', async (_label, row, main) => {
    kms.usable = row.usable;
    const right = await fresh(row, 'same');
    const w = worldOf(row, main);
    const steps = [];
    for (let again = 0; again < 3; again++) steps.push(await step(w, row, main, 'same'));
    const first = steps[0]!;
    if (!IN_PLACE.has(form)) {
      for (const { ops } of steps) expect(ops).toEqual([]);
      const isRight = JSON.stringify(w.live.get('F')) === JSON.stringify(right);
      expect(first.said).toHaveLength(isRight ? 0 : 1);
      if (steps.some(({ failed }) => failed)) return;
      for (const { said } of steps.slice(1)) expect(said).toEqual([]);
    } else {
      expect(steps.flatMap(({ ops }) => ops)).not.toContain('create');
      expect(w.live.get('F')).toEqual(right);
    }
    if (!main.shown) {
      const settled = THROUGH_AN_OUTPUT.has(row.level) ? steps.slice(2) : steps;
      for (const { shown, ops, failed } of settled) if (ops.length === 0 && !failed) expect(shown).toBe(false);
    }
  });

  it.each(own)('%s: edited later', async (_label, row, main) => {
    kms.usable = row.usable;
    // The edits take turns.
    const moves = ['x', 'y', 'yval', 'twin', 'q'] as const;
    const at = SAMPLE.indexOf(row);
    for (const move of [moves[at % 5]!, moves[(at + 2) % 5]!]) {
      const w = worldOf(row, main);
      const said = (await step(w, row, main, 'same')).said.join('\n');
      await step(w, row, main, 'same');
      const { ops, failed } = await step(w, row, main, move);
      if (failed) continue;
      const right = JSON.stringify(w.live.get('F')) === JSON.stringify(await fresh(row, move));
      if (ops.length > 0) expect(right).toBe(true);
      if (main.edits[move].includes('create') && ops.length === 0 && !right) expect(said).not.toBe('');
      if (!ops.includes('create') && move === 'y') expect(main.edits.y).not.toContain('create');
      // What the first deploy said such an edit does.
      if (move !== 'yval' && move !== 'twin') continue;
      if (/A later deploy does not replace it/.test(said)) expect(ops).not.toContain('create');
      if (/replaces the resource if a reference to a secret/.test(said) && row.text !== 'public') {
        expect(ops).toContain('create');
      }
    }
  });
});
