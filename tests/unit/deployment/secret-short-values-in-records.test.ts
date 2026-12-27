/**
 * A secret of any length stays out of every record: states, journals, outputs and exports, for
 * readers one and two reads away from the value.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ secret: '' }));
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
      send: async ({ input }: { input: { SecretId: string } }) => ({
        SecretString: input.SecretId === 'short' ? STORE.secret : 'alphaalpha-alphaone',
        ARN: `arn:${input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

await loadProviderClasses();

/** Each holds a `^`, which no other text of these stacks does. */
const VALUES = { 1: '^', 2: '^q', 3: '^q9', 8: '^q9^w8^e' };
const FORMS = {
  whole: (value: unknown) => value,
  joined: (value: unknown) => join('pub/', value),
  cut: (value: unknown) => cut(1, '/', join('pub/', value)),
  'cut beside a reference': (value: unknown) =>
    cut(0, '/', join(value, '/', '{{resolve:secretsmanager:db}}')),
};
const SOURCES = {
  'NoEcho parameter': { Ref: 'Pin' },
  reference: '{{resolve:secretsmanager:short}}',
};
const ROUTES = ['same stack', 'nested stack', 'Fn::ImportValue', 'Fn::GetStackOutput'] as const;

const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const read = (id: string, attribute = 'Value') => ({ 'Fn::GetAtt': [id, attribute] });
const parameter = (Value: unknown, Description: string) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});

interface Edits {
  producer?: string;
  reader?: string;
}
type Stack = { name: string; template: object; child?: object };

function stacksOf(route: (typeof ROUTES)[number], value: unknown, pin: string, edits: Edits): Stack[] {
  const { producer = 'a', reader = 'a' } = edits;
  const Parameters = { Pin: { Type: 'String', NoEcho: true, Default: pin } };
  const P = parameter(value, producer);
  const readers = (source: unknown) => ({
    R: parameter(source, reader),
    Z: parameter({ 'Fn::Join': ['|', ['z', read('R')]] }, reader),
  });
  const Outputs = {
    One: { Value: read('R') },
    Two: { Value: read('Z'), Export: { Name: 'two' } },
  };
  if (route === 'same stack') {
    return [
      { name: 's', template: { Parameters, Resources: { P, ...readers(read('P')) }, Outputs } },
    ];
  }
  if (route === 'nested stack') {
    const child = {
      Parameters: { In: { Type: 'String' } },
      Resources: readers({ Ref: 'In' }),
      Outputs,
    };
    const Child = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: {
        TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
        Parameters: { In: read('P') },
      },
    };
    const After = parameter(read('Child', 'Outputs.One'), reader);
    return [{ name: 's', template: { Parameters, Resources: { P, Child, After } }, child }];
  }
  const O = { Value: read('P'), Export: { Name: 'o' } };
  const source =
    route === 'Fn::ImportValue'
      ? { 'Fn::ImportValue': 'o' }
      : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } };
  return [
    { name: 'q', template: { Parameters, Resources: { P }, Outputs: { O } } },
    { name: 'c', template: { Resources: readers(source), Outputs } },
  ];
}

/** Every place of a record that holds the secret. */
function clearIn(node: unknown, path = ''): string[] {
  if (typeof node === 'string') return node.includes('^') ? [`${path}=${node.slice(0, 40)}`] : [];
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, child]) => clearIn(child, `${path}.${key}`));
}
const recorded = (h: Harness): string[] => [
  ...clearIn(Object.fromEntries(h.states), 'state'),
  ...clearIn(h.journal, 'journal'),
  ...[...h.journals].flatMap(([name, text]) => (text.includes('^') ? [`bucket journal ${name}`] : [])),
];

async function walk(route: (typeof ROUTES)[number], value: unknown, pin: string, readsBack: boolean) {
  const found: string[] = [];
  const h = secretSplitHarness();
  h.readsBack = readsBack;
  h.echo = (sent) => ({ ...sent });
  const run = async (step: string, edits: Edits, options: object = {}): Promise<void> => {
    for (const { name, template, child } of stacksOf(route, value, pin, edits)) {
      h.stack = name;
      const refusal = await h
        .deploy(template as never, { captureObservedState: readsBack, ...options }, child as never)
        .then(
          () => '',
          (error: Error) => error.message
        );
      const ofNoEcho = JSON.stringify(value).includes('"Pin"');
      // As main: without a key for its MAC, and with nothing read back, the producer is sent again.
      const known =
        ofNoEcho &&
        (name === 'c'
          ? refusal.includes('holds only as ***') && h.sent.length === 0
          : !readsBack && refusal === '' && h.sent.every((sent) => sent === 'update P'));
      if (step.startsWith('unchanged') && !known && (h.sent.length > 0 || refusal !== '')) {
        found.push(`${step}: ${name} sent ${h.sent.join()} ${refusal}`);
      }
      found.push(...recorded(h).map((place) => `${step}: ${place}`));
    }
  };
  await run('create', {});
  await run('unchanged', {});
  await run('unchanged again', {});
  await run('reader edit', { reader: 'b' });
  await run('unchanged after the reader edit', { reader: 'b' });
  await run('producer edit', { producer: 'b', reader: 'b' });
  h.refused.add('Z');
  await run('automatic rollback', { producer: 'c', reader: 'c' });
  await run('failed reader', { producer: 'c', reader: 'c' }, { noRollback: true });
  h.refused.clear();
  await h.rollback().catch(() => undefined);
  found.push(...recorded(h).map((place) => `cdkd rollback: ${place}`));
  await run('after the rollback', { producer: 'd', reader: 'd' });
  return [...new Set(found)];
}

beforeEach(() => {
  STORE.secret = '';
});

describe.each(ROUTES)('%s', (route) => {
  const rows = Object.keys(SOURCES).flatMap((source) =>
    Object.keys(FORMS).flatMap((form) => [true, false].map((readsBack) => ({ source, form, readsBack })))
  );
  it.each(rows)('$source, $form, read back: $readsBack', async ({ source, form, readsBack }) => {
    const found: Record<string, string[]> = {};
    for (const [length, text] of Object.entries(VALUES)) {
      STORE.secret = text;
      const value = FORMS[form as keyof typeof FORMS](SOURCES[source as keyof typeof SOURCES]);
      const places = await walk(route, value, text, readsBack);
      if (places.length > 0) found[length] = places;
    }
    expect(found).toEqual({});
  });
});
