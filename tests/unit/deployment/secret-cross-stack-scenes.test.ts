/**
 * A stack `q` whose output is built from a secret, and a reader `R` of it that nobody edits:
 * every form of the output x route x reader x record, over a rotation and an edit of `q`.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1 }));
const WARNED = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(
      ['setLevel', 'debug', 'info', 'error'].map((name) => [name, vi.fn()])
    ),
    warn: (text: string) => void WARNED.push(text),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { VersionId?: string } }) => {
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: ['', 'alphaalpha-alphaone', 'deltadelta-deltaone'][version],
          ARN: 'arn:db',
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

type Pair = readonly [CloudFormationTemplate, CloudFormationTemplate?];
type Text = (secret: string) => string;
const REFERENCE = '{{resolve:secretsmanager:db}}';
const PIECE = { 'Fn::Select': [0, { 'Fn::Split': ['-', REFERENCE] }] };
const join = (value: unknown): object => ({ 'Fn::Join': ['', ['db=', value, ';']] });
const base64: Text = (text) => Buffer.from(text).toString('base64');
const first: Text = (text) => text.split('-')[0]!;
const FORMS: Record<string, readonly [value: unknown, text: Text]> = {
  whole: [REFERENCE, (secret) => secret],
  joined: [join(REFERENCE), (secret) => `db=${secret};`],
  piece: [PIECE, first],
  joinedPiece: [join(PIECE), (secret) => `db=${first(secret)};`],
  base64: [{ 'Fn::Base64': REFERENCE }, base64],
};
const READERS: Record<string, readonly [value: (read: unknown) => unknown, text: Text]> = {
  bare: [(read) => read, (text) => text],
  cut: [(read) => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', read] }] }), first],
  base64: [(read) => ({ 'Fn::Base64': read }), base64],
};
interface Row {
  form: string;
  attribute: 'Value' | 'Url';
  reader: string;
  route: 'output' | 'import' | 'nested' | 'flat';
  property: 'Value' | 'Name';
  record: 'ours' | 'older';
}
const rows: Row[] = Object.keys(FORMS).flatMap((form) =>
  (['Value', 'Url'] as const).flatMap((attribute) =>
    Object.keys(READERS).flatMap((reader) =>
      (['output', 'import', 'nested', 'flat'] as const).flatMap((route) =>
        (['Value', 'Name'] as const).flatMap((property) =>
          (['ours', 'older'] as const).map((record) => ({
            form,
            attribute,
            reader,
            route,
            property,
            record,
          }))
        )
      )
    )
  )
);

const parameter = (Value: unknown, Description: string, rest: object = {}): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description, ...rest },
});
/** Each stack of the row, `q` first. */
function stacks(row: Row, q: string, c: string): Array<readonly [string, Pair]> {
  const P = parameter(FORMS[row.form]![0], q);
  const value = { 'Fn::GetAtt': ['P', row.attribute] };
  const R = (read: unknown): object => {
    const built = READERS[row.reader]![0](read);
    return row.property === 'Name'
      ? parameter('plain', c, { Name: built })
      : parameter(built, c);
  };
  const one = (template: object, child?: object): Pair => [template as never, child as never];
  if (row.route === 'flat') return [['q', one({ Resources: { P, R: R(value) } })]];
  if (row.route === 'nested') {
    const child = { Resources: { P }, Outputs: { O: { Value: value } } };
    const TemplateURL = createHash('sha256').update(JSON.stringify(child)).digest('hex');
    const Child = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL } };
    const over = R({ 'Fn::GetAtt': ['Child', 'Outputs.O'] });
    return [['q', one({ Resources: { Child, R: over } }, child)]];
  }
  const read =
    row.route === 'import'
      ? { 'Fn::ImportValue': 'shared' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    [
      'q',
      one({ Resources: { P }, Outputs: { O: { Value: value, Export: { Name: 'shared' } } } }),
    ],
    ['c', one({ Resources: { R: R(read) } })],
  ];
}

const attributesOf = (sent: Record<string, unknown>): Record<string, unknown> => ({
  ...sent,
  Url: `https://${String(sent['Value'])}@h`,
});

/** As a cdkd before this change: a piece is masked under its own name only, a read nowhere. */
function asOlder(h: Harness, row: Row): void {
  const P = h.live.get('P')!;
  const output = attributesOf(P)[row.attribute];
  for (const [name, state] of h.states) {
    const copy = structuredClone(state) as unknown as {
      resources: Record<string, Record<string, unknown>>;
      outputs?: Record<string, unknown>;
      [key: string]: unknown;
    };
    for (const field of ['outputMaskedSources', 'outputReferenceProvenance', 'outputGenerations']) {
      delete copy[field];
    }
    for (const name_ of Object.keys(copy.outputs ?? {})) copy.outputs![name_] = output;
    for (const [id, record] of Object.entries(copy.resources)) {
      for (const field of [
        'maskedSources',
        'nestedOutputGenerations',
        'nestedNameAttributes',
        'noEchoAttributeNames',
      ]) {
        delete record[field];
      }
      const live = h.live.get(id);
      if (id === 'P') {
        delete record['maskedPropertySpelledFingerprints'];
        const own = (record['properties'] as Record<string, unknown>)['Value'];
        record['attributes'] = own === '***' ? { ...attributesOf(P), Value: own } : attributesOf({ ...P, Value: own });
      } else if (live === undefined) {
        record['attributes'] = { 'Outputs.O': output };
      } else {
        record['properties'] = { ...live };
        record['attributes'] = attributesOf(live);
        for (const field of Object.keys(record)) {
          if (/^(maskedProperty|derivedSecretLeaves|referenceProvenance)/.test(field)) {
            delete record[field];
          }
        }
      }
    }
    h.states.set(name, copy as never);
  }
}

async function start(row: Row): Promise<Harness> {
  STORE.current = 1;
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = attributesOf;
  expect(await run(h, row, 'a', 'a')).toBe('');
  if (row.record === 'older') asOlder(h, row);
  sent.length = 0;
  return h;
}
const sent: string[] = [];
async function run(h: Harness, row: Row, q: string, c: string): Promise<string> {
  let error = '';
  for (const [name, [template, child]] of stacks(row, q, c)) {
    h.stack = name;
    try {
      await h.deploy(template, {}, child);
    } catch (thrown) {
      for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
        error += `${e.message}\n`;
      }
    }
    for (const write of h.sent) {
      sent.push(write);
      // No spelling of a secret is ever a value to send.
      expect(JSON.stringify([...h.live.values()])).not.toMatch(/\*\*\*|\{\{resolve:/);
    }
  }
  return error;
}
/** What `R` holds when it follows the value `P` holds now. */
function following(row: Row, h: Harness): string {
  const output = attributesOf(h.live.get('P')!)[row.attribute] as string;
  return READERS[row.reader]![1](output);
}
const held = (row: Row, h: Harness): unknown => h.live.get('R')![row.property];
const toR = (): string[] => sent.filter((write) => write.endsWith(' R'));
const EXPORTS = /would change or remove exports/;
/** The plan reads another export than the one in the clear: as with an older cdkd, it is refused. */
const clearExport = (row: Row): boolean => row.route === 'import' && row.record === 'older';

describe.each(rows)('$form.$attribute by $route, read $reader into $property, record $record', (row) => {
  it('an edit of the producer beside the secret replaces no reader', async () => {
    const h = await start(row);
    const before = held(row, h);
    for (let i = 0; i < 3; i++) {
      WARNED.length = 0;
      const error = await run(h, row, 'b', 'a');
      if (clearExport(row)) expect(error).toMatch(/^$|would change or remove exports/);
      else expect(error).toBe('');
    }
    if (row.record === 'ours') expect(WARNED).toEqual([]);
    expect(toR().filter((write) => write !== 'update R')).toEqual([]);
    if (row.property === 'Name' || row.record === 'ours') expect(toR().length).toBeLessThan(2);
    if (row.property === 'Name') expect(toR()).toEqual([]);
    expect(held(row, h)).toBe(before);
    expect(following(row, h)).toBe(before);
  });

  it('a rotation alone sends nothing, and never the value of today', async () => {
    const h = await start(row);
    STORE.current = 2;
    for (let i = 0; i < 2; i++) {
      const error = await run(h, row, 'a', 'a');
      if (row.record === 'ours') expect(error).toBe('');
    }
    expect(toR()).toEqual([]);
    expect(held(row, h)).toBe(following(row, h));
  });

  it('the reader follows a producer that was sent the new version, or is refused by name', async () => {
    const h = await start(row);
    STORE.current = 2;
    const error = await run(h, row, 'b', 'a');
    const again = await run(h, row, 'b', 'a');
    expect(toR().filter((write) => write !== 'update R')).toEqual([]);
    if (EXPORTS.test(error)) expect(row.route).toBe('import');
    else if (row.property === 'Name') {
      expect(again).toMatch(/requires replacement \(immutable property changed: Name\)/);
      expect(toR()).toEqual([]);
      return;
    } else {
      expect(again).toBe('');
      expect(toR()).toEqual(['update R']);
    }
    expect(held(row, h)).toBe(following(row, h));
  });
});
