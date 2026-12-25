/**
 * A property that reads the output of a nested stack, where state holds the output only as `***`:
 * an edit of what it stands for cannot be told, so a deploy that leaves AWS with the value of the
 * one before says so, and one that has nothing to send says nothing.
 */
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
import {
  EVERY,
  keyOf,
  levelTemplate,
  SHORT_VALUE,
  type Move,
  type Row,
} from './_held-reference-levels.js';
import { World } from './_held-reference-world.js';

const rows = EVERY.filter(({ level }) => level === 'outread').flatMap((row) =>
  [true, false].flatMap((reported) =>
    [true, false].map((usable): Row => ({ ...row, reported, usable }))
  )
);
const nameOf = (row: Row): string =>
  `${row.form} ${row.text}, reported ${row.reported}, key ${row.usable}`;
const named = (lines: readonly string[]): string[] =>
  lines.filter((line) => /(?:^|\W)F(?:\W|$)/.test(line));

async function deploy(w: World, row: Row, move: Move): Promise<unknown> {
  const failure = await w.deploy(levelTemplate(w.nested.bind(w), row, move), {
    forceStatefulRecreation: true,
  });
  expect(failure).toBeUndefined();
  return w.live.get('F');
}
const worldOf = (row: Row): World => new World(row.reported ? [] : [keyOf(row)]);

beforeEach(resetDoubles);

let stale = 0;
describe.each(['y', 'yval', 'twin'] as const)('edit %s', (move) => {
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    Object.assign(aws.secret, { twin: aws.secret.long, shorttwin: aws.secret.short });
    const right = await deploy(worldOf(row), row, move);
    const w = worldOf(row);
    await deploy(w, row, 'same');
    if (JSON.stringify(await deploy(w, row, move)) === JSON.stringify(right)) return;
    stale++;
    expect(named(logged.warn)).not.toEqual([]);
    expect(logged.printed.join('\n')).not.toMatch(/plain-secret-value|plain-secure-value|q~7/);
  });
});

it('met edits that are not sent', () => expect(stale).toBeGreaterThan(300));

it.each(['fnbYQ', 'udbY', 'tdXbYQ', 'ecb'])('%s: an unchanged stack gets no note', async (form) => {
  const row: Row = { form, text: 'secret', level: 'outread', reported: true, usable: true };
  const w = worldOf(row);
  await deploy(w, row, 'same');
  await deploy(w, row, 'same');
  expect(logged.warn.filter((line) => line.includes('output of a nested stack'))).toEqual([]);
});
