/**
 * `R` reads what `P` was built from a secret, in the same stack, through an output, an import or a
 * nested stack. An unchanged stack settles, whoever wrote its records; a value that did move is
 * listed and sent; and no secret stays in the state.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, gone: false }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'warn', 'error'].map((name) => [name, vi.fn()])
    ),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        if (STORE.gone && input.VersionId?.endsWith('1')) {
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        }
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: ['alphaalpha-alphaone', 'deltadelta-deltaone'][version - 1],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { secretSplitHarness, type Harness } from './_secret-split-harness.js';
import MAIN_RECORDS from './_secret-main-records.json' with { type: 'json' };

const PARAMETER = 'AWS::SSM::Parameter';
const REF = '{{resolve:secretsmanager:db}}';
const SECRET_TEXT = /alphaalpha|alphaone|deltadelta|deltaone|YWxwaGFhbHBoY|ZGVsdGFkZWx0Y/;

type Shape = (value: unknown) => unknown;
const cut =
  (delimiter: string, index: number): Shape =>
  (value) => ({ 'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }] });
const join =
  (before: string, after: string): Shape =>
  (value) => ({ 'Fn::Join': ['', [before, value, after]] });
const base64: Shape = (value) => ({ 'Fn::Base64': value });
const bare: Shape = (value) => value;

const parameter = (Value: unknown, Description = 'a') => ({
  Type: PARAMETER,
  Properties: { Type: 'String', Value, Description },
});
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const reader = (prop: string, value: unknown, Description: string) => ({
  Type: PARAMETER,
  Properties: {
    Type: 'String',
    ...(prop === 'Name' ? { Name: value, Value: 'plain' } : { Value: value }),
    Description,
  },
});

interface Row {
  secret: Shape;
  attribute: string;
  output: Shape;
  shape: Shape;
  route: string;
  prop: string;
}
type Stack = [name: string, template: object, child?: object];
function stacks(
  { secret, attribute, output, shape, route, prop }: Row,
  description = 'a',
  readerDescription = 'a'
): Stack[] {
  const P = parameter(secret(REF), description);
  const value = output(read('P', attribute));
  if (route === 'flat') return [['q', { Resources: { P, R: reader(prop, shape(value), readerDescription) } }]];
  if (route === 'nested') {
    const child = { Resources: { P }, Outputs: { O: { Value: value } } };
    const Child = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: {
        TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
        Parameters: {},
      },
    };
    const R = reader(prop, shape(read('Child', 'Outputs.O')), readerDescription);
    return [['q', { Resources: { Child, R } }, child]];
  }
  const source =
    route === 'import'
      ? { 'Fn::ImportValue': 'shared' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    ['q', { Resources: { P }, Outputs: { O: { Value: value, Export: { Name: 'shared' } } } }],
    ['c', { Resources: { R: reader(prop, shape(source), readerDescription) } }],
  ];
}

function harness(): Harness {
  STORE.current = 1;
  STORE.gone = false;
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = (sent) => ({
    ...sent,
    ...(typeof sent['Value'] === 'string' && { Url: `https://${sent['Value']}@h` }),
  });
  return h;
}

/** What the diff lists before each deploy, and what the deploy then sends. */
async function run(h: Harness, all: Stack[]): Promise<{ shown: string[]; sent: string[] }> {
  const shown: string[] = [];
  const sent: string[] = [];
  for (const [name, template, child] of all) {
    h.stack = name;
    const diff = await h.diff(template as never, child as never);
    shown.push(
      ...[...diff.changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([id]) => id)
    );
    await h.deploy(template as never, {}, child as never);
    sent.push(...h.sent);
  }
  return { shown, sent };
}
const NOTHING = { shown: [], sent: [] };
const stateText = (h: Harness): string => JSON.stringify([...h.states]);

const ROUTES = ['flat', 'output', 'import', 'nested'];
const PROPS = ['Value', 'Name'];
const NO_DELIMITER = 'a cut in the output that finds no delimiter';
const READS: Record<string, Pick<Row, 'secret' | 'attribute' | 'output' | 'shape'>> = {
  'a cut that leaves exactly the secret': { secret: join('db=', ''), attribute: 'Value', output: bare, shape: cut('=', 1) },
  'the same, cut in the output': { secret: join('db=', ''), attribute: 'Value', output: cut('=', 1), shape: bare },
  [NO_DELIMITER]: { secret: bare, attribute: 'Value', output: cut('@', 0), shape: bare },
  'a cut of an address': { secret: bare, attribute: 'Url', output: bare, shape: cut('//', 1) },
  'a piece of a piece': { secret: cut('-', 0), attribute: 'Url', output: cut('@', 0), shape: cut('//', 1) },
  'text that shares letters with the secret': { secret: cut('-', 0), attribute: 'Value', output: bare, shape: join('/alphax/by-', '') },
  'the base64 of a piece': { secret: cut('-', 0), attribute: 'Value', output: bare, shape: base64 },
};
const rows = Object.keys(READS)
  .flatMap((what) => ROUTES.flatMap((route) => PROPS.map((prop) => ({ what, route, prop }))))
  // Such an export is refused as changed even by an unchanged deploy, as before.
  .filter(({ what, route }) => what !== NO_DELIMITER || route !== 'import');

describe('an unchanged stack settles', () => {
  it.each(rows)('$what, $route, $prop', async ({ what, route, prop }) => {
    const all = stacks({ ...READS[what]!, route, prop });
    const h = harness();
    await run(h, all);
    expect(await run(h, all)).toEqual(NOTHING);
    const { saves } = h;
    STORE.current = 2;
    expect(await run(h, all)).toEqual(NOTHING);
    expect(h.saves).toBe(saves);
    STORE.gone = true;
    expect(await run(h, all)).toEqual(NOTHING);
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});

/** Why the reader of a value that moved is not sent, or `undefined` where it is. */
function refusalOf(what: string, route: string, prop: string): RegExp | undefined {
  // A piece under another attribute name is not known to follow the property.
  if (route === 'import' && what !== 'a piece of a piece') return /would change or remove exports/;
  return prop === 'Name' ? /requires replacement .*immutable property changed: Name/ : undefined;
}

describe('a producer edited after a rotation', () => {
  it.each(rows)('its reader is listed and sent: $what, $route, $prop', async ({ what, route, prop }) => {
    const row = { ...READS[what]!, route, prop };
    const h = harness();
    await run(h, stacks(row));
    STORE.current = 2;
    const refusal = refusalOf(what, route, prop);
    if (refusal !== undefined) {
      let text = '';
      await run(h, stacks(row, 'b')).catch((thrown: unknown) => {
        for (let at = thrown as Error | undefined; at; at = at.cause as Error | undefined) {
          text += `${at.message}\n`;
        }
      });
      expect(text).toMatch(refusal);
    } else {
      const second = await run(h, stacks(row, 'b'));
      const right = harness();
      STORE.current = 2;
      await run(right, stacks(row, 'b'));
      expect(second.sent.some((op) => op.endsWith(' R'))).toBe(true);
      expect(second.shown).toContain('R');
      expect(h.live.get('R')).toEqual(right.live.get('R'));
      expect(await run(h, stacks(row, 'b'))).toEqual(NOTHING);
    }
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});

describe('a create-only name whose secret version is gone', () => {
  const names = rows.filter(({ prop }) => prop === 'Name');
  it.each(names)('is never sent another value: $what, $route', async ({ what, route, prop }) => {
    const row = { ...READS[what]!, route, prop };
    const h = harness();
    await run(h, stacks(row));
    const before = structuredClone(h.live.get('R')) as Record<string, unknown>;
    STORE.current = 2;
    STORE.gone = true;
    await run(h, stacks(row, 'a', 'b')).catch(() => undefined);
    expect((h.live.get('R') as Record<string, unknown>)['Name']).toBe(before['Name']);
  });
});

/** Written by the release before this one, from the templates that `stacks` gives. */
const MAIN_ROWS: Record<string, Row> = {
  whole_Url_bare_sl_flat_Name: { secret: bare, attribute: 'Url', output: bare, shape: cut('//', 1), route: 'flat', prop: 'Name' },
  whole_Url_bare_sl_flat_Value: { secret: bare, attribute: 'Url', output: bare, shape: cut('//', 1), route: 'flat', prop: 'Value' },
  whole_Url_sl_bare_import_Name: { secret: bare, attribute: 'Url', output: cut('//', 1), shape: bare, route: 'import', prop: 'Name' },
  whole_Value_bare_b64_output_Value: { secret: bare, attribute: 'Value', output: bare, shape: base64, route: 'output', prop: 'Value' },
  whole_Value_cut_bare_import_Name: { secret: bare, attribute: 'Value', output: cut('-', 0), shape: bare, route: 'import', prop: 'Name' },
  whole_Value_bare_path_output_Name: { secret: bare, attribute: 'Value', output: bare, shape: join('/alphax/by-', ''), route: 'output', prop: 'Name' },
};
function harnessOf(id: string): Harness {
  const h = harness();
  const seed = structuredClone(MAIN_RECORDS)[id as keyof typeof MAIN_RECORDS];
  for (const field of ['states', 'live', 'copies'] as const) {
    for (const [key, value] of seed[field] as unknown as Array<[string, never]>) {
      h[field].set(key, value);
    }
  }
  return h;
}

describe('records of an older cdkd', () => {
  it.each(Object.keys(MAIN_ROWS))('a rotation alone sends nothing: %s', async (id) => {
    const h = harnessOf(id);
    const all = stacks(MAIN_ROWS[id]!);
    STORE.current = 2;
    expect((await run(h, all)).sent).toEqual([]);
    expect(await run(h, all)).toEqual(NOTHING);
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });

  it.each(Object.keys(MAIN_ROWS))('the diff lists what the deploy sends: %s', async (id) => {
    const h = harnessOf(id);
    STORE.current = 2;
    for (const stack of stacks(MAIN_ROWS[id]!, 'b')) {
      const { shown, sent } = await run(h, [stack]).catch(() => ({ shown: ['R'], sent: [] }));
      for (const op of sent) expect(shown).toContain(op.split(' ')[1]);
    }
  });
});

describe('a record that shows the secret', () => {
  it.each(rows)('is masked by a deploy that sends nothing: $what, $route, $prop', async ({ what, route, prop }) => {
    const all = stacks({ ...READS[what]!, route, prop });
    const h = harness();
    await run(h, all);
    for (const state of h.states.values()) {
      const record = state.resources['R'];
      if (record === undefined) continue;
      const sent = structuredClone(h.live.get('R')) as Record<string, unknown>;
      state.resources['R'] = {
        physicalId: record.physicalId,
        resourceType: record.resourceType,
        properties: sent,
        attributes: { ...sent },
        observedProperties: { ...sent },
        ...(record.dependencies && { dependencies: record.dependencies }),
      };
    }
    expect(stateText(h)).toMatch(SECRET_TEXT);
    expect((await run(h, all)).sent.filter((op) => !op.startsWith('update'))).toEqual([]);
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});

describe('a resource made anew after its record was dropped', () => {
  const secrets: Record<string, unknown> = {
    whole: REF,
    piece: cut('-', 0)(REF),
    other: cut('-', 1)(REF),
    base64: base64(REF),
    joined: join('db=', ';')(REF),
  };
  const cases = Object.keys(secrets).flatMap((from) =>
    Object.keys(secrets).flatMap((to) =>
      ['Url', 'Value'].flatMap((attribute) =>
        (['bare', 'base64'] as const).map((shape) => ({ from, to, attribute, shape }))
      )
    )
  );
  it.each(cases)('serves its readers at once: $from to $to, $attribute, $shape', async (row) => {
    const template = (secret: unknown) => ({
      Resources: {
        P: parameter(secret),
        R: parameter((row.shape === 'bare' ? bare : base64)(read('P', 'Value'))),
        Z: parameter(read('R', row.attribute)),
      },
    });
    const h = harness();
    await run(h, [['q', template(secrets[row.from])]]);
    delete h.states.get('q')!.resources['R'];
    const all: Stack[] = [['q', template(secrets[row.to])]];
    const { shown, sent } = await run(h, all);
    const right = harness();
    await run(right, all);
    expect(h.live.get('Z')).toEqual(right.live.get('Z'));
    if (sent.includes('update Z')) expect(shown).toContain('Z');
    expect(stateText(h)).not.toMatch(SECRET_TEXT);
  });
});
