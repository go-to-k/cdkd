/**
 * A value cdkd rebuilds for a reader of a masked record is, byte for byte, what the create sent.
 * Where cdkd cannot rebuild it, the reader is refused by name and nothing is sent.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ hmacKey: true }));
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
        SecretString: 'alpha/bravo|charlie',
        ARN: `arn:${input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) => {
  const real = await actual<object>();
  const { kmsModule } = await import('./_held-reference-doubles.js');
  const module = kmsModule(real) as { KMSClient: new (...args: unknown[]) => { send: unknown } };
  class KMSClient extends module.KMSClient {
    constructor(...args: unknown[]) {
      super(...args);
      const send = this.send as (command: unknown) => Promise<unknown>;
      this.send = async (command: unknown) => {
        if (!STORE.hmacKey) throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
        return send.call(this, command);
      };
    }
  }
  return { ...module, KMSClient };
});

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness } from './_secret-split-harness.js';

await loadProviderClasses();

const DB = '{{resolve:secretsmanager:db}}';
/** What the outer stack hands to the nested one, and the parameters it declares for it. */
const GIVEN: Record<string, { value: unknown; Parameters?: object; type?: string }> = {
  reference: { value: DB },
  'reference, newline': { value: `${DB}\n` },
  'text and reference, newline': { value: `x-${DB}\n` },
  'spaces, text and reference': { value: `  x-${DB}` },
  ...Object.fromEntries(
    [
      ['NoEcho text', 'String', 'opensesame/one'],
      ['NoEcho text, padded', 'String', ' opensesame/one\n'],
      ['short NoEcho, padded', 'String', ' 7q9\n'],
      ['NoEcho number', 'Number', '0.50'],
      ['whole NoEcho number', 'Number', '83'],
      ['zero NoEcho number', 'Number', '0'],
      ['NoEcho number, padded', 'Number', ' 007\n'],
    ].flatMap(([name, Type, Default]) =>
      (Type === 'Number' ? ['String', 'Number'] : ['String']).map((type) => [
        type === 'Number' ? `${name}, to a Number` : name,
        { value: { Ref: 'P' }, type, Parameters: { P: { Type, NoEcho: true, Default } } },
      ])
    )
  ),
};
const join = (...items: unknown[]) => ({ 'Fn::Join': ['', items] });
const cut = (delimiter: string, value: unknown) => ({
  'Fn::Select': [0, { 'Fn::Split': [delimiter, value] }],
});
const FORMS: Record<string, (value: unknown) => unknown> = {
  whole: (value) => value,
  joined: (value) => join('pre-', value, '-post'),
  sub: (value) => ({ 'Fn::Sub': ['<${v}>', { v: value }] }),
  encoded: (value) => ({ 'Fn::Base64': value }),
  cut: (value) => cut('/', value),
};
const get = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const reader = (value: unknown, Description: string) => ({
  Type: 'AWS::Lambda::Function',
  Properties: {
    Code: { ZipFile: 'x' },
    Role: 'arn:aws:iam::123456789012:role/r',
    Handler: 'i.h',
    Runtime: 'nodejs22.x',
    Description,
    Environment: { Variables: { V: value } },
  },
});
const nested = (child: object, Parameters: object) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: {
    TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
    Parameters,
  },
});
const ssm = (Value: unknown, Description = 'k') => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});

const HOPS = {
  /** The output is built of the parameter. */
  output: (form: (value: unknown) => unknown, k: string) => ({
    resources: { K: ssm('public', k) },
    value: form({ Ref: 'In' }),
  }),
  /** The output is read back from a resource that holds the parameter. */
  resource: (form: (value: unknown) => unknown, k: string) => ({
    resources: { K: ssm({ Ref: 'In' }, k) },
    value: form(get('K', 'Value')),
  }),
  'resource that holds the form': (form: (value: unknown) => unknown, k: string) => ({
    resources: { K: ssm(form({ Ref: 'In' }), k) },
    value: get('K', 'Value'),
  }),
};

function stackOf(
  given: { value: unknown; Parameters?: object; type?: string },
  hop: keyof typeof HOPS,
  form: (value: unknown) => unknown,
  edits: { reader: string; producer: string }
) {
  const { resources, value } = HOPS[hop](form, edits.producer);
  const child = {
    Parameters: { In: { Type: given.type ?? 'String' } },
    Resources: resources,
    Outputs: { O: { Value: value } },
  };
  const template = {
    Parameters: given.Parameters ?? {},
    Resources: {
      Child: nested(child, { In: given.value }),
      R: reader(get('Child', 'Outputs.O'), edits.reader),
      Again: reader(join('again-', get('Child', 'Outputs.O')), edits.reader),
    },
  };
  return { template, child };
}

beforeEach(() => {
  STORE.hmacKey = true;
});

const rows = Object.keys(GIVEN).flatMap((given) =>
  (Object.keys(HOPS) as Array<keyof typeof HOPS>).flatMap((hop) =>
    [true, false].flatMap((hmacKey) => [true, false].map((echo) => ({ given, hop, hmacKey, echo })))
  )
);
describe('a rebuilt value is the one the create sent', () => {
  it.each(rows)('$given, $hop, HMAC key: $hmacKey, attributes: $echo', async (row) => {
    STORE.hmacKey = row.hmacKey;
    const wrong: string[] = [];
    let created = 0;
    for (const [name, form] of Object.entries(FORMS)) {
      const h = secretSplitHarness();
      // AWS stores text, whatever scalar it is sent.
      if (row.echo) {
        h.echo = (sent) =>
          Object.fromEntries(
            Object.entries(sent).map(([key, value]) => [
              key,
              typeof value === 'object' ? value : String(value),
            ])
          );
      }
      const held = (id: string): unknown =>
        (h.live.get(id)?.['Environment'] as { Variables: { V: unknown } })?.Variables.V;
      const run = async (edits: { reader: string; producer: string }): Promise<string> => {
        const { template, child } = stackOf(GIVEN[row.given]!, row.hop, form, edits);
        return h.deploy(template as never, {}, child as never).then(
          () => '',
          (error: Error) => {
            let text = '';
            for (let at: Error | undefined = error; at; at = at.cause as Error) text += `${at.message}\n`;
            return text;
          }
        );
      };
      const refused = await run({ reader: 'a', producer: 'a' });
      // `Fn::Base64` and `Fn::Split` take no number.
      if (refused !== '') continue;
      created += 1;
      const sent = { R: held('R'), Again: held('Again') };
      for (const [step, edits] of [
        ['unchanged', { reader: 'a', producer: 'a' }],
        ['reader edit', { reader: 'b', producer: 'a' }],
        ['unchanged after it', { reader: 'b', producer: 'a' }],
        ['producer edit', { reader: 'b', producer: 'b' }],
        ['both', { reader: 'c', producer: 'c' }],
      ] as const) {
        const refusal = await run(edits);
        const now = { R: held('R'), Again: held('Again') };
        if (JSON.stringify(now) !== JSON.stringify(sent)) {
          wrong.push(`${name}, ${step}: ${JSON.stringify(sent)} became ${JSON.stringify(now)}`);
        }
        // Without a key nothing proves a `NoEcho` value unmoved, so the same value is sent again.
        const proven = row.hmacKey && refusal === '';
        if (step === 'unchanged' && proven && h.sent.length > 0) {
          wrong.push(`${name}, ${step}: sent ${h.sent.join()}`);
        }
        if (refusal !== '' && !/Cannot resolve /.test(refusal)) {
          wrong.push(`${name}, ${step}: refused without a name: ${refusal}`);
        }
      }
    }
    expect(created).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });
});
