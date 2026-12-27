/**
 * What a comparison of hidden values must leave to the plain one: public asterisks, the text beside
 * a read, a tag change, a forced replacement, and the number of state reads.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1, reads: 0 }));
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
        STORE.reads++;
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

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

await loadProviderClasses();

const REF = '{{resolve:secretsmanager:db}}';
const cut = (index: number, delimiter: string, value: unknown) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const read = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const parameter = (Value: unknown, more: object = {}) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description: 'a', ...more },
});
const nested = (child: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex') },
});
type Template = { Resources: Record<string, unknown>; Outputs?: Record<string, unknown> };

beforeEach(() => {
  STORE.current = 1;
});
function harness(): Harness {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.noEchoData = () => undefined;
  h.echo = (sent) => ({ ...sent, Url: sent['Value'] });
  return h;
}
const valueOf = (h: Harness, id: string): string => (h.live.get(id) as { Value: string }).Value;


async function run(h: Harness, stack: string, template: object, child?: object, options: object = {}) {
  h.stack = stack;
  h.reads = 0;
  const refused = await h
    .deploy(structuredClone(template) as never, options as never, child as never)
    .then(
      () => '',
      (error: Error) => {
        let text = '';
        for (let at: Error | undefined = error; at; at = at.cause as Error) text += `${at.message}\n`;
        return text;
      }
    );
  return { sent: [...h.sent], refused, reads: h.reads };
}

it('a cut finds the asterisks of a public list where the user wrote them', async () => {
  const h = harness();
  const member = { 'Fn::Select': [1, { Ref: 'P' }] };
  const template = {
    Parameters: { P: { Type: 'CommaDelimitedList', Default: '***,abc***def:tail' } },
    Resources: { R: parameter(cut(0, ':', member)) },
  };
  await run(h, 'q', template);
  expect(valueOf(h, 'R')).toBe('abc***def');
  expect((await run(h, 'q', template)).sent).toEqual([]);
});

describe('an export another stack imports', () => {
  const source = read('P', 'Value');
  it.each([
    ['the Region', { 'Fn::Join': ['/', [source, { Ref: 'AWS::Region' }]] }, true],
    ['the Region in a Sub', { 'Fn::Sub': '${P.Value}/${AWS::Region}' }, true],
    ['a parameter', { 'Fn::Join': ['/', [source, { Ref: 'In' }]] }, true],
    ['a text', { 'Fn::Join': ['/', [source, 'x']] }, true],
    ['nothing', source, false],
  ])('that gains %s is refused as changed: %#', async (_name, now, changes) => {
    const h = harness();
    const producer = (Value: unknown) => ({
      Parameters: { In: { Type: 'String', Default: 'q' } },
      Resources: { P: parameter(REF) },
      Outputs: { O: { Value, Export: { Name: 'o' } } },
    });
    await run(h, 'q', producer(source));
    await run(h, 'c', { Resources: { R: parameter({ 'Fn::ImportValue': 'o' }) } });
    const { refused, sent } = await run(h, 'q', producer(now));
    expect(refused.includes('would change')).toBe(changes);
    expect(sent).toEqual([]);
  });
});

it('a tag change alone reaches a nested stack fed by a NoEcho attribute, or is refused', async () => {
  const h = harness();
  h.noEchoData = () => ({ Token: 'tok-secret-1' });
  const child = {
    Parameters: { In: { Type: 'String', NoEcho: true } },
    Resources: { Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'x' } } },
  };
  const row = nested(child);
  const template = {
    Resources: {
      C: {
        Type: 'Custom::Token',
        Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:f' },
      },
      Child: { ...row, Properties: { ...row.Properties, Parameters: { In: read('C', 'Token') } } },
    },
  };
  await run(h, 'q', template, child, { stackTags: { Env: 'a' } });
  const { refused } = await run(h, 'q', template, child, { stackTags: { Env: 'b' } });
  expect(refused).toContain('Cannot resolve C.Token for Child');
  expect(JSON.stringify([...h.states])).not.toMatch(/"Env"[^}]{0,12}"b"/);
});

it.each([
  [true, ['create P', 'delete P']],
  [false, ['update P']],
])('--replace-resource is kept where the property is not create-only: %s', async (forced, sent) => {
  const h = harness();
  const template = (value: unknown) => ({ Resources: { P: parameter(value) } });
  await run(h, 'q', template(REF));
  const options = {
    replaceResources: { stackName: 'q', logicalIds: new Set(['P']) },
    forceStatefulRecreation: true,
  };
  expect(
    (await run(h, 'q', template(cut(0, ',', 'new,part')), undefined, forced ? options : {})).sent
  ).toEqual(sent);
});

/** Each number is main's, but for the one read that tells whether an imported secret moved. */
describe('state reads of an unchanged deploy', () => {
  const SHAPES: Record<string, (value: unknown) => unknown> = {
    whole: (value) => value,
    cut: (value) => cut(0, '-', value),
    joined: (value) => join('x-', value),
    encoded: (value) => ({ 'Fn::Base64': value }),
  };
  const VALUES = { reference: REF, piece: cut(0, '-', REF), 'public asterisks': 'banner *** ready' };
  const rows = Object.keys(VALUES).flatMap((value) =>
    Object.keys(SHAPES).flatMap((shape) =>
      [true, false].map((indexed) => ({ value, shape, indexed }))
    )
  );
  it.each(rows)('$value, $shape, from the index: $indexed', async ({ value, shape, indexed }) => {
    const counts: number[] = [];
    for (const readers of [1, 6]) {
      const h = harness();
      h.indexed = indexed;
      const names = Array.from({ length: readers }, (_, i) => `${i}`);
      const Outputs = Object.fromEntries(
        names.map((i) => [`O${i}`, { Value: read('P', 'Value'), Export: { Name: `o${i}` } }])
      );
      const P = parameter(VALUES[value as keyof typeof VALUES]);
      await run(h, 'q', { Resources: { P }, Outputs });
      const consumer = {
        Resources: Object.fromEntries(
          names.map((i) => [`R${i}`, parameter(SHAPES[shape]!({ 'Fn::ImportValue': `o${i}` }))])
        ),
      };
      await run(h, 'c', consumer);
      const { sent, reads } = await run(h, "c", consumer);
      expect(sent).toEqual([]);
      counts.push(reads);
    }
    const once = indexed && value === 'public asterisks' ? 3 : 4;
    expect(counts).toEqual([once, once]);
  });
});
