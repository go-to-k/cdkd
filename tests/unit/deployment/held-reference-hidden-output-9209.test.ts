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
import type { Bag } from './_held-reference-harness.js';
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

async function deploy(w: World, row: Row, move: Move): Promise<unknown> {
  const failure = await w.deploy(levelTemplate(w.nested.bind(w), row, move), {
    forceStatefulRecreation: true,
  });
  expect(failure).toBeUndefined();
  return w.live.get('F');
}
const worldOf = (row: Row): World => new World(row.reported ? [] : [keyOf(row)]);

beforeEach(resetDoubles);

const hidden = (value: unknown): unknown => {
  if (typeof value === 'string') return value.includes('{{resolve:secretsmanager') ? '***' : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(hidden);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hidden(item)]));
};
/** As a cdkd recorded the reader that masked an output holding a secret beside other text. */
function asOlderRecord(w: World): void {
  for (const state of w.states.values()) {
    const record = state.resources['F'];
    if (record === undefined) continue;
    record.properties = hidden(record.properties) as Bag;
    delete record.maskedSources;
    delete record.referenceProvenance;
    delete record.maskedPropertySpelledFingerprints;
  }
}

describe.each(['y', 'yval', 'twin'] as const)('edit %s', (move) => {
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    Object.assign(aws.secret, { twin: aws.secret.long, shorttwin: aws.secret.short });
    const right = await deploy(worldOf(row), row, move);
    for (const older of [false, true]) {
      logged.printed.length = 0;
      const w = worldOf(row);
      await deploy(w, row, 'same');
      if (older) asOlderRecord(w);
      expect(await deploy(w, row, move), `older ${older}`).toEqual(right);
      // This edit writes the value itself in the template.
      if (move === 'yval') continue;
      expect(logged.printed.join('\n')).not.toMatch(/plain-secret-value|plain-secure-value|q~7/);
    }
  });
});

describe('unchanged', () => {
  it.each(rows.map((row) => [nameOf(row), row] as const))('%s', async (_name, row) => {
    kms.usable = row.usable;
    if (row.text.startsWith('short')) aws.secret.short = SHORT_VALUE;
    const w = worldOf(row);
    await deploy(w, row, 'same');
    for (let i = 0; i < 2; i++) {
      await deploy(w, row, 'same');
      expect(logged.warn.filter((line) => line.includes('output of a nested stack'))).toEqual([]);
    }
  });
});

describe('the stack whose output is read takes', () => {
  const SECRET = (field: string): string => `{{resolve:secretsmanager:app:SecretString:${field}::}}`;
  const mixed = (field: string): string => `a ${SECRET(field)} b {{resolve:ssm:/app/public:1}}`;
  const echo = (w: World, given: unknown, more: Bag = {}, declared: Bag = {}): Bag =>
    w.nested(
      {
        Parameters: { Y: { Type: 'String' }, ...declared },
        Resources: { W: { Type: 'AWS::CloudFormation::WaitConditionHandle', Properties: {} } },
        Outputs: { YO: { Value: { Ref: 'Y' } } },
      },
      { Y: given, ...more }
    );
  const outputOf = (id: string): Bag => ({ 'Fn::GetAtt': [id, 'Outputs.YO'] });
  const X = { Type: 'String', NoEcho: true };
  const CASES: Record<string, (w: World) => Bag> = {
    'the reference': (w) => ({ A: echo(w, { Ref: 'Y' }) }),
    'a hidden output itself': (w) => ({ B: echo(w, { Ref: 'Y' }), A: echo(w, outputOf('B')) }),
    'a `NoEcho` value beside it': (w) => ({
      A: echo(w, { Ref: 'Y' }, { X: { Ref: 'X' } }, { X }),
    }),
  };
  it.each(
    Object.keys(CASES).flatMap((name) =>
      [true, false].flatMap((usable) => [true, false].map((older) => [name, usable, older] as const))
    )
  )('%s, key %s, older record %s: only an edit replaces the reader', async (name, usable, older) => {
    kms.usable = usable;
    const w = new World();
    const template = (field: string): Bag => ({
      Parameters: { Y: { Type: 'String', Default: mixed(field) }, X: { ...X, Default: 'hidden' } },
      Resources: {
        ...CASES[name]!(w),
        F: {
          Type: 'AWS::RDS::DBInstance',
          Properties: { MasterUsername: outputOf('A') },
        },
      },
    });
    const user = (): unknown => (w.live.get('F') as Bag)['MasterUsername'];
    for (let i = 0; i < 4; i++) {
      expect(await w.deploy(template('long'))).toBeUndefined();
      if (older) asOlderRecord(w);
    }
    const before = user();
    if (!older) {
      // The database is not lost without the user's word.
      const refused = (await w.deploy(template('short'))) as Error;
      expect(String(refused.cause)).toContain('--force-stateful-recreation');
      expect(user()).toBe(before);
    }
    expect(await w.deploy(template('short'), { forceStatefulRecreation: true })).toBeUndefined();
    expect(user()).not.toBe(before);
    for (let i = 0; i < 2; i++) expect(await w.deploy(template('short'))).toBeUndefined();
  });
});
