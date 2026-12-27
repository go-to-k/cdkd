/**
 * Every way to write a held reference in one create-only property, at every distance, over records
 * the last cdkd before held references were resolved wrote (`_held-reference-levels.jsonl`, with
 * what that cdkd then does). An unchanged template replaces nothing and sends nothing that cdkd
 * would not, `cdkd diff` agrees, and the text that stays at AWS is reported once. No record,
 * journal entry or line holds a hidden value, however short it is.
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
import { sameAroundWhitespace, type Bag } from './_held-reference-harness.js';
import {
  FORMS,
  IN_PLACE,
  levelTemplate,
  SAMPLE,
  SHORT_VALUE,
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

const HIDDEN = ['hidden-one', 'hidden-two', 'plain-secret-value', 'plain-secure-value', SHORT_VALUE];
/** Also inside an encoded text: a value below the length a mask looks for is only found whole. */
const showsHidden = (text: string): boolean =>
  [text, ...(text.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? []).map((part) => Buffer.from(part, 'base64').toString('latin1'))]
    .some((part) => HIDDEN.some((value) => part.includes(value)));

async function step(w: World, row: Row, main: MainRow, move: Move) {
  const template = levelTemplate(w.nested.bind(w), row, move);
  const leaks: string[] = [];
  // The edit that spells the value in the template hides nothing.
  const search = (texts: readonly string[]): void => {
    if (move !== 'yval') leaks.push(...texts.filter(showsHidden));
  };
  const preview = await w.diff(template);
  search([JSON.stringify(preview), ...logged.printed]);
  const shown = preview.changed.some((id) => id.endsWith('/F'));
  const failure = await w.deploy(template, { forceStatefulRecreation: true });
  // The older cdkd left some outputs in plain text: a save on the way still holds them, not the last.
  const left = showsHidden(JSON.stringify(main.states));
  search([...w.states.values(), ...(left ? [] : w.written)].map((written) => JSON.stringify(written)));
  search(logged.printed);
  expect(leaks).toEqual([]);
  if (main.fails !== true && (move === 'same' || main.edits[move] !== 'failed')) expect(failure).toBeUndefined();
  return {
    failed: failure !== undefined,
    shown,
    ops: w.sent.filter((s) => s.id === 'F').map((s) => s.op),
    said: logged.warn.filter((line) => HOLDS.test(line)),
  };
}

/** What an older record hides whole, a new one can hide by piece. */
const SPLITS: ReadonlySet<string> = new Set(['udSel', 'sg']);
const recorded = (w: World): unknown =>
  [...w.states.values()].map(({ resources }) => resources['F']?.properties).find(Boolean);

async function fresh(row: Row, move: Move) {
  const w = new World(unreported(row));
  expect(await w.deploy(levelTemplate(w.nested.bind(w), row, move))).toBeUndefined();
  return { live: w.live.get('F'), record: recorded(w) };
}

beforeEach(() => {
  resetDoubles();
  Object.assign(aws.secret, { twin: aws.secret.long, shorttwin: SHORT_VALUE });
});

it('has a record for each row', () => {
  expect(rows).toHaveLength(SAMPLE.length);
  expect(rows.filter((row) => JSON.stringify(row.live).includes('{{resolve:')).length).toBeGreaterThan(100);
});

it('replaces nothing for whitespace once another edit runs the nested stack that reads the output', async () => {
  const at = SAMPLE.flatMap((row, i) =>
    row.text === 'script' && row.level === 'sib' && ['fnY', 'rds'].includes(row.form) && row.usable ? [i] : []
  );
  expect(at.length).toBeGreaterThan(1);
  for (const i of at) {
    const w = worldOf(SAMPLE[i]!, rows[i]!);
    expect((await step(w, SAMPLE[i]!, rows[i]!, 'same')).ops).toEqual([]);
    const edited = await step(w, SAMPLE[i]!, rows[i]!, 'q');
    expect([edited.failed, edited.ops]).toEqual([false, []]);
  }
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
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    const { live: right, record } = await fresh(row, 'same');
    const w = worldOf(row, main);
    const steps = [];
    for (let again = 0; again < 3; again++) steps.push(await step(w, row, main, 'same'));
    const first = steps[0]!;
    if (!IN_PLACE.has(form)) {
      for (const { ops } of steps) expect(ops).toEqual([]);
      const isRight = sameAroundWhitespace(w.live.get('F'), right);
      expect(first.said).toHaveLength(isRight ? 0 : 1);
      if (steps.some(({ failed }) => failed)) return;
      for (const { said } of steps.slice(1)) expect(said).toEqual([]);
    } else {
      expect(steps.flatMap(({ ops }) => ops)).not.toContain('create');
      expect(sameAroundWhitespace(w.live.get('F'), right)).toBe(true);
    }
    if (!SPLITS.has(form) && !THROUGH_AN_OUTPUT.has(row.level) && steps.every(({ failed }) => !failed)) expect(recorded(w)).toEqual(record);
    // A nested stack records `***` for a short secret beside a public value, and the diff compares
    // that with the text, as it does for the reference written in the template.
    if (!main.shown && !(row.text === 'shortmixed' && row.level.startsWith('two'))) {
      const settled = THROUGH_AN_OUTPUT.has(row.level) ? steps.slice(2) : steps;
      for (const { shown, ops, failed } of settled) if (ops.length === 0 && !failed) expect(shown).toBe(false);
    }
  }, 30_000);

  it.each(own)('%s: edited later', async (_label, row, main) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    // The edits take turns.
    const moves = ['x', 'y', 'yval', 'twin', 'q'] as const;
    const at = SAMPLE.indexOf(row);
    for (const move of [moves[at % 5]!, moves[(at + 2) % 5]!]) {
      const w = worldOf(row, main);
      const said = (await step(w, row, main, 'same')).said.join('\n');
      await step(w, row, main, 'same');
      const { ops, failed } = await step(w, row, main, move);
      if (failed) continue;
      const right = sameAroundWhitespace(w.live.get('F'), (await fresh(row, move)).live);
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
  }, 30_000);
});
