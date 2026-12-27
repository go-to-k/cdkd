/**
 * A rotated secret alone is acted on as before for every way to write a held reference: sent where
 * the older cdkd sends the new value, and left where it sends nothing. So is a changed `NoEcho`
 * value beside it. Whatever is sent holds the current values, and `cdkd diff` lists what is sent.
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
  EVERY,
  IN_PLACE,
  keyOf,
  levelTemplate,
  LEVELS,
  READ_BACK,
  REPLACED,
  SAMPLE,
  SHORT_VALUE,
  type Move,
  type Row,
} from './_held-reference-levels.js';
import { World } from './_held-reference-world.js';

/**
 * What the older cdkd sends, per form and text, one letter per level: `n`othing, `r`eplaces,
 * `u`pdates; `t`, `c` and `d` are those three where it sends the text of a reference or `***`. In
 * capitals where its diff lists the resource. `!` where its own deploy fails.
 */
const ACTIONS = JSON.parse(
  readFileSync(new URL('./_held-reference-rotation.json', import.meta.url), 'utf8')
) as Record<'rotated' | 'shorter' | 'both', Record<string, string>>;
/**
 * What this version does otherwise. Its records name the version a producer was sent, so a reader
 * follows a newer one also beside a `NoEcho` value; so does one whose AWS value differs from the
 * output it reads.
 */
const OTHERWISE: Record<string, string[]> = {
  'lenv secret sib': ['update'],
  'rdsj secret sib': ['create'],
  'tdXYQ secret sib': ['create'],
  'udY secret sib': ['create'],
  // No key, and no needle for so short a value: the deploy warns how to apply it.
  'tdXYQ short outread': [],
};
const OTHERWISE_OLDER: Record<string, string[]> = {
  'ecb secret outread': ['update'],
  'ecb secure outread': ['update'],
  'tdXbYQ secret outread': ['create'],
};
const keyOfRow = (row: Row): string => `${row.form} ${row.text} ${row.level}`;
const OPS: Record<string, string[]> = {
  n: [],
  t: [],
  r: ['create'],
  c: ['create'],
  u: ['update'],
  d: ['update'],
};
const AT: readonly string[] = [...LEVELS, ...READ_BACK];
const actionOf = (move: keyof typeof ACTIONS, row: Row) => {
  const code = ACTIONS[move][`${row.form} ${row.text}`]![AT.indexOf(row.level)]!;
  const small = code.toLowerCase();
  return {
    ops: OPS[small],
    sendsText: 'tcd'.includes(small),
    /** Its diff does not list what it sends, or lists what it does not send. */
    disagrees: small !== '!' && (code !== small) !== OPS[small]!.length > 0,
  };
};

const set = (long: string, short: string): void => {
  Object.assign(aws.secret, { long, short, twin: long, shorttwin: short });
};
/** A record names the version it was sent, so the versions are read in the order they were then. */
async function start(row: Row, shorts: readonly string[]): Promise<void> {
  resetDoubles();
  kms.usable = row.usable;
  aws.versions.length = 0;
  for (const short of shorts) {
    set('plain-secret-value', short);
    await aws.sm();
  }
}
const shortOf = (row: Row): string => (row.text.startsWith('short') ? SHORT_VALUE : 'q7');
const rotate = (): void => set('rotated-secret', 'z~8');

const NOTED = /read a NoEcho parameter, whose value state holds only as \*\*\*/;
async function step(w: World, row: Row, move: Move) {
  const template = levelTemplate(w.nested.bind(w), row, move);
  const shown = (await w.diff(template)).changed.some((id) => id.endsWith('/F'));
  const noted = logged.printed.some((line) => NOTED.test(line));
  const failure = await w.deploy(template, { forceStatefulRecreation: true });
  return {
    shown,
    noted,
    failed: failure !== undefined,
    warned: logged.warn.length > 0,
    ops: w.sent.filter((s) => s.id === 'F').map((s) => s.op),
  };
}
type Step = Awaited<ReturnType<typeof step>>;
const worldOf = (row: Row): World => new World(row.reported ? [] : [keyOf(row)]);
async function right(row: Row, move: Move): Promise<unknown> {
  const w = worldOf(row);
  expect(await w.deploy(levelTemplate(w.nested.bind(w), row, move))).toBeUndefined();
  return w.live.get('F');
}

const nameOf = (row: Row): string =>
  `${row.form} ${row.text} ${row.level}, reported ${row.reported}, key ${row.usable}`;
const reads = (row: Row, name: string): boolean =>
  JSON.stringify(levelTemplate(new World([]).nested, { ...row, level: 'top' })['Resources']).match(
    new RegExp(`"Ref":"${name}"|\\$\\{${name}\\}`)
  ) !== null;

/** What holds of a step after a rotation, whatever wrote the records. */
async function expectSent(w: World, row: Row, move: Move, { ops, failed }: Step): Promise<void> {
  if (failed || ops.length === 0) return;
  expect(ops).toHaveLength(1);
  expect(sameAroundWhitespace(w.live.get('F'), await right(row, move))).toBe(true);
}

function expectAsBefore(row: Row, now: Step, main: ReturnType<typeof actionOf>): void {
  // Also where the older cdkd fails.
  expect(now.failed).toBe(false);
  if (main.ops === undefined) return;
  const otherwise = OTHERWISE[keyOfRow(row)];
  if (otherwise !== undefined) {
    expect(now).toMatchObject({ ops: otherwise, warned: true });
    return;
  }
  if (!main.sendsText) expect(now.ops).toEqual(main.ops);
  // The reference it sent was not rotated. No key: nothing proves the hidden value beside it.
  else if (now.ops.length > 0 && !IN_PLACE.has(row.form) && main.ops.length === 0) {
    expect({ usable: row.usable, hides: reads(row, 'X'), warned: now.warned }).toEqual({
      usable: false,
      hides: true,
      warned: true,
    });
  }
  if (!main.disagrees && !now.noted) expect(now.shown).toBe(now.ops.length > 0);
}

beforeEach(resetDoubles);

it('has an action for each row', () => {
  for (const actions of Object.values(ACTIONS)) {
    expect(Object.values(actions).join('')).toMatch(/^[ntrcud!]*$/i);
    expect(Object.values(actions).join('')).toHaveLength(EVERY.length);
  }
  const rotated = Object.values(ACTIONS.rotated).join('');
  expect(rotated.match(/[ru]/gi)!.length).toBeGreaterThan(150);
  expect(rotated.match(/n/gi)!.length).toBeGreaterThan(600);
});

describe('a secret is rotated', () => {
  it.each(EVERY.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    await start(row, [shortOf(row)]);
    const w = worldOf(row);
    expect((await step(w, row, 'same')).ops).toEqual(['create']);
    rotate();
    const now = await step(w, row, 'same');
    await expectSent(w, row, 'same', now);
    expectAsBefore(row, now, actionOf('rotated', row));
    const next = await step(w, row, 'same');
    await expectSent(w, row, 'same', next);
    if (!IN_PLACE.has(row.form)) expect(next.ops).toEqual([]);
  });
});

describe('the NoEcho value beside it is shortened', () => {
  // With and without a rotation, a text in turn.
  const rows = EVERY.flatMap((row, at) => {
    const rotated = Math.floor(at / AT.length) % 2 === 0;
    return reads(row, 'X') ? [[`${nameOf(row)}, rotated ${rotated}`, row, rotated] as const] : [];
  });
  it.each(rows)('%s', async (_name, row, rotated) => {
    await start(row, [shortOf(row)]);
    const w = worldOf(row);
    await step(w, row, 'same');
    if (rotated) rotate();
    const now = await step(w, row, 'shorter');
    await expectSent(w, row, 'shorter', now);
    const main = actionOf(rotated ? 'both' : 'shorter', row);
    const ops = rotated ? (OTHERWISE[keyOfRow(row)] ?? main.ops) : main.ops;
    if (main.ops !== undefined) expect(now.ops).toEqual(ops);
    // Not sent, as before: a readback that may be inexact proves no change, and the deploy says so.
    if (now.ops.length === 0) expect(now.warned).toBe(true);
  });
});

describe('a secret is rotated under the records of the older cdkd', () => {
  const [common, ...records] = readFileSync(
    new URL('./_held-reference-levels.jsonl', import.meta.url),
    'utf8'
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line)) as [Bag, ...Array<{ states: Bag; live: Record<string, Bag> }>];
  const sameTurn = new Set(EVERY.map(nameOf));
  const rows = SAMPLE.flatMap((row, at) =>
    sameTurn.has(nameOf(row)) ? [[nameOf(row), row, records[at]!] as const] : []
  );
  it.each(rows)('%s', async (_name, row, { states, live }) => {
    await start(row, [...new Set(['q7', shortOf(row)])]);
    const w = worldOf(row);
    for (const [stackName, state] of Object.entries(structuredClone(states))) {
      w.states.set(stackName, { ...structuredClone(common), stackName, ...(state as Bag) } as never);
    }
    for (const [id, props] of Object.entries(structuredClone(live))) w.live.set(id, props);
    rotate();
    const now = await step(w, row, 'same');
    await expectSent(w, row, 'same', now);
    const main = actionOf('rotated', row);
    if (main.ops !== undefined && !main.sendsText)
      expect(now.ops).toEqual(OTHERWISE_OLDER[keyOfRow(row)] ?? main.ops);
    // A deploy that sent the text corrects it in place once, and replaces nothing.
    if (main.sendsText && main.ops!.length === 0) expect(now.ops).not.toContain('create');
  });
});

describe('a secret is rotated where the older cdkd replaces by the versions of its record', () => {
  const records = readFileSync(new URL('./_held-reference-replaced.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line)) as Array<{ states: Bag; live: Record<string, Bag> }>;
  // Also after a deploy with nothing to send, which writes the record again.
  const rows = REPLACED.flatMap((row, at) =>
    [false, true].map(
      (settled) =>
        [
          `${nameOf(row)}${row.cc ? ', Cloud Control' : ''}, settled ${settled}`,
          row,
          records[at]!,
          settled,
        ] as const
    )
  );
  it('has a record for each row', () => expect(records).toHaveLength(REPLACED.length));
  it.each(rows)('%s', async (_name, row, { states, live }, settled) => {
    await start(row, ['q7']);
    const empty = (): World =>
      new World(row.reported ? [] : [keyOf(row)], row.cc ? ['AWS::ECS::TaskDefinition'] : []);
    const w = empty();
    for (const [name, state] of Object.entries(states)) w.states.set(name, structuredClone(state) as never);
    for (const [id, props] of Object.entries(live)) w.live.set(id, structuredClone(props));
    if (settled) expect((await step(w, row, 'same')).ops).toEqual([]);
    rotate();
    const now = await step(w, row, 'same');
    // Not listed, as before: `cdkd diff` reads no secret.
    expect(now).toMatchObject({ ops: ['create'], shown: false, failed: false });
    const fresh = empty();
    await step(fresh, row, 'same');
    // Cloud Control also gets a generated name.
    expect(w.live.get('F')![keyOf(row)]).toEqual(fresh.live.get('F')![keyOf(row)]);
    expect((await step(w, row, 'same')).ops).toEqual([]);
  });
});

describe('an edit of a value that the property does not use', () => {
  // State names the reference where the older cdkd holds `***`, and replaces for any edit.
  const rows = EVERY.filter(
    ({ form, text, level }) =>
      form === 'udSel' && ['secret', 'secure', 'short'].includes(text) && !level.endsWith('b64')
  );
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    await start(row, [shortOf(row)]);
    const w = worldOf(row);
    await step(w, row, 'same');
    const { ops } = await step(w, row, 'q');
    const named = JSON.stringify(
      [...w.states.values()].map(({ resources }) => resources['F']?.properties)
    ).includes('{{resolve:');
    if (named) expect(ops).toEqual([]);
    else await expectSent(w, row, 'q', { ops } as Step);
  });
});
