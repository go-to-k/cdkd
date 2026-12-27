/**
 * The first deploys over records that the last cdkd before references held by a parameter or a
 * mapping were resolved wrote (`_held-reference-main-records.jsonl`, with what that cdkd then sent
 * for each move). Where it sends, so does this one; where it is quiet, this one sends only what
 * AWS holds as text, and it replaces nothing that the older one would not. A later move is sent.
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
import { PUBLIC, SECRET, SHORT, sameAroundWhitespace, type Bag } from './_held-reference-harness.js';
import {
  KINDS,
  LEVELS,
  MOVES,
  movesOf,
  templateOf,
  WRITERS,
  type Writer,
} from './_held-reference-upgrade-table.js';
import { World } from './_held-reference-world.js';

interface MainRecord {
  states: Record<string, Bag>;
  live: Record<string, Bag>;
  /** What the older cdkd sends in its next two deploys, by move. */
  sends: Record<string, string[]>;
  /** Whether its `cdkd diff` shows a change before the first of them. */
  shown: Record<string, boolean>;
}
const [common, ...records] = readFileSync(
  new URL('./_held-reference-main-records.jsonl', import.meta.url),
  'utf8'
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line)) as [Bag, ...MainRecord[]];

const SECRETS = { long: 'firstly-a-secret', short: 'another-b-secret' };
const unreported = (row: Writer): string[] => (row.reported ? [] : [KINDS[row.kind]!.key]);

/** The base64 of `{{resolve:` where it starts at each byte of a group. */
const ENCODED = ['e3tyZXNvbHZl', 't7cmVzb2x2', 'e3Jlc29sdmU6'];
const holdsText = (live: unknown): boolean => {
  const text = JSON.stringify(live);
  return text.includes('{{resolve:') || ENCODED.some((opener) => text.includes(opener));
};

/** What only the first deploy says. */
const UPGRADE = /did not record which|AWS (?:may hold|holds) the text/;

function worldOf(row: Writer, record: MainRecord): World {
  const w = new World(unreported(row));
  for (const [stackName, own] of Object.entries(structuredClone(record.states))) {
    w.states.set(stackName, { ...structuredClone(common), stackName, ...own } as never);
  }
  for (const [id, props] of Object.entries(structuredClone(record.live))) w.live.set(id, props);
  return w;
}

beforeEach(resetDoubles);

it('has a record for each writer', () => {
  expect(records).toHaveLength(WRITERS.length);
  const sent = records.flatMap((r) => Object.values(r.sends)).filter(([first]) => first !== '');
  expect(sent.length).toBeGreaterThan(100);
  expect(records.filter((r) => holdsText(r.live['F'])).length).toBeGreaterThan(50);
});

describe.each(LEVELS)('%s', (level) => {
  const rows = WRITERS.flatMap((row, at) =>
    row.level === level ? movesOf(row).map((move) => ({ row, move, record: records[at]! })) : []
  );
  const label = ({ row, move }: (typeof rows)[number]): string =>
    `${row.kind} ${row.shape} over ${row.source} (${row.text}), ${move}, key ${row.usable}, reported ${row.reported}`;

  it.each(rows.map((r) => [label(r), r] as const))('%s', async (_label, { row, move, record }) => {
    kms.usable = row.usable;
    aws.secret = { ...SECRETS };
    const to = MOVES[move]![1];
    const fresh = new World(unreported(row));
    expect(await fresh.deploy(templateOf(fresh, row, to))).toBeUndefined();
    const right = fresh.live.get('F');

    const w = worldOf(row, record);
    const before = structuredClone(w.live.get('F'));
    // Exactly: an update that brings a value AWS holds padded onto the trimmed one replaces nothing.
    const wasRight = JSON.stringify(before) === JSON.stringify(right);
    const run = async (): Promise<string> => {
      logged.warn.length = 0;
      expect(await w.deploy(templateOf(w, row, to))).toBeUndefined();
      const written = JSON.stringify(w.written);
      for (const secret of Object.values(SECRETS)) {
        expect(written).not.toContain(secret);
        expect(logged.warn.join('\n')).not.toContain(secret);
      }
      return w.sent.map((s) => s.op).join('+');
    };

    const [older, olderAgain] = record.sends[move]! as [string, string];
    const preview = await w.diff(templateOf(w, row, to));
    const first = await run();
    if (level === 'the stack' && record.shown[move] === (older !== '')) {
      expect(preview.changed).toEqual(first === '' ? [] : ['R/F']);
    }
    if (first.includes('create')) expect(older).toContain('create');
    if (older !== '') expect(first).not.toBe('');
    if (wasRight && older === '') expect(first).toBe('');
    const isRight = sameAroundWhitespace(w.live.get('F'), right);
    // What this cdkd sends is the trimmed value itself.
    if (first !== '') expect(w.live.get('F')).toEqual(right);
    if (holdsText(before) && row.kind === 'mutable') expect(isRight).toBe(true);
    if (!isRight) expect(logged.warn.join('\n')).toMatch(/\bF\b|\bParameters\b/);

    for (let again = 0; again < 2; again++) {
      // The preview of a nested stack does not have the values its parent passes.
      if (level === 'the stack' && olderAgain === '') {
        expect((await w.diff(templateOf(w, row, to))).changed).toEqual([]);
      }
      const sent = await run();
      if (olderAgain === '') expect(sent).toBe('');
    }
    expect(logged.warn.filter((line) => UPGRADE.test(line))).toEqual([]);
    // Drift reports the whitespace AWS still holds around a value an earlier cdkd sent.
    if (row.reported && JSON.stringify(w.live.get('F')) === JSON.stringify(right)) {
      expect((await w.drift()).filter(({ kind, cause }) => kind === 'drifted' && !cause)).toEqual([]);
    }

    const rightFor = async (token: string): Promise<unknown> => {
      const other = new World(unreported(row));
      expect(await other.deploy(templateOf(other, row, token))).toBeUndefined();
      return other.live.get('F');
    };
    const send = async (token: string): Promise<boolean> => {
      const value = await rightFor(token);
      logged.warn.length = 0;
      expect(await w.deploy(templateOf(w, row, token))).toBeUndefined();
      if (w.sent.length === 0) return false;
      expect(w.live.get('F')).toEqual(value);
      return true;
    };
    const tokens = [SECRET, SHORT].filter((token) => token !== to);
    if (!(await send(tokens[0]!))) {
      // The child had not run since the upgrade: its record says as little now as it did then.
      expect(level).toContain('child');
      expect(logged.warn.join('\n')).toContain('did not record which');
      expect(await send(to === PUBLIC ? SHORT : to)).toBe(true);
    }
  });
});

/** Nothing tells whether the public reference moved: its text was joined to a masked value. */
describe('a public reference an older record cannot tell apart', () => {
  const unknown = 'which reference its inputs held';
  it.each([
    ['the stack', 'mutable', 'join(NoEcho)', 'beside a NoEcho value'],
    ['the stack', 'mutable', 'b64(join(NoEcho))', 'encoded beside a NoEcho value'],
    ['a child given it', 'create-only', 'b64(if)', 'passed by the parent'],
    ['a child given the string', 'create-only', 'b64(sub)', 'encoded in a string passed by the parent'],
  ])('%s, %s, %s: %s, is warned of once and not sent', async (level, kind, shape) => {
    const at = WRITERS.findIndex(
      (row) =>
        row.level === level &&
        row.kind === kind &&
        row.shape === shape &&
        row.from === 'public' &&
        row.reported &&
        row.usable
    );
    const row = WRITERS[at]!;
    kms.usable = true;
    aws.secret = { ...SECRETS };
    const w = worldOf(row, records[at]!);
    const warned = async (): Promise<number> => {
      expect(await w.deploy(templateOf(w, row, PUBLIC))).toBeUndefined();
      expect(w.sent).toEqual([]);
      return logged.warn.filter((line) => line.includes(unknown)).length;
    };
    expect(await warned()).toBe(1);
    expect(await warned()).toBe(0);
  });
});
