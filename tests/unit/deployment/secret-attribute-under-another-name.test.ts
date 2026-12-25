/**
 * A producer's property holds a secret, and a reader takes it back through an attribute of any
 * name. When the producer is sent another secret, the reader ends with what a new stack gets.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input: { SecretId: string } }) => ({
        SecretString: VALUES[command.input.SecretId],
        ARN: `arn:${command.input.SecretId}`,
        VersionId: '00000000-0000-4000-8000-000000000001',
      }),
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      if (command.input.Message === undefined) {
        throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
      }
      if (KMS.down) throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { getLogger } from '../../../src/utils/logger.js';
import { PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

Object.assign(VALUES, {
  db: 'alphaalpha-alphaone',
  other: 'bravobravo-bravotwo',
});
const DB = '{{resolve:secretsmanager:db}}';
const OTHER = '{{resolve:secretsmanager:other}}';
const join = (...items: unknown[]): unknown => ({ 'Fn::Join': ['/', items] });
const READERS = {
  Value: (value: unknown) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value: value },
  }),
  Endpoint: (value: unknown) => ({
    Type: 'AWS::SNS::Subscription',
    Properties: { Protocol: 'https', TopicArn: 't', Endpoint: value },
  }),
};
type Property = keyof typeof READERS;
const PROPERTIES = Object.keys(READERS) as Property[];
const stack = (resources: object, more: object = {}): CloudFormationTemplate =>
  ({ ...more, Resources: resources }) as unknown as CloudFormationTemplate;
const started = (kms: boolean): Harness => {
  const h = secretSplitHarness();
  h.echo = (properties) => ({
    ...properties,
    ...('Value' in properties && {
      Alias: properties['Value'],
      Url: `https://x/${String(properties['Value'])}`,
    }),
  });
  KMS.down = !kms;
  return h;
};
const recordOf = (h: Harness, id: string, name = PARENT) => h.states.get(name)!.resources[id]!;
const warned = (): string =>
  vi.mocked(getLogger().warn).mock.calls.map(([line]) => String(line)).join('\n');

const SHAPES = {
  whole: (value: unknown) => value,
  piece: (value: unknown) => ({ 'Fn::Select': [1, { 'Fn::Split': ['-', value] }] }),
  'longer text': (value: unknown) => join('pre', value),
};
const ATTRIBUTES = ['Value', 'Alias', 'Url'];
type Source = 'a NoEcho parameter' | 'a reference' | 'a parameter holding a reference';
const SOURCES: Source[] = ['a NoEcho parameter', 'a reference', 'a parameter holding a reference'];
type Shape = keyof typeof SHAPES;

const rows = [true, false].flatMap((kms) =>
  PROPERTIES.flatMap((property) =>
    (Object.keys(SHAPES) as Shape[]).flatMap((shape) =>
      SOURCES.flatMap((source) =>
        // The text of a reference is cut before it is resolved, and this one has no such piece.
        shape === 'piece' && source === 'a parameter holding a reference'
          ? []
          : ATTRIBUTES.map((attribute) => ({ kms, property, shape, source, attribute }))
      )
    )
  )
);
type Row = (typeof rows)[number];

const templateOf = (row: Row, which: 'db' | 'other'): CloudFormationTemplate => {
  const literal = which === 'db' ? DB : OTHER;
  const noEcho = row.source === 'a NoEcho parameter';
  const spec = noEcho
    ? { Type: 'String', NoEcho: true, Default: VALUES[which] }
    : { Type: 'String', Default: literal };
  const from = row.source === 'a reference' ? literal : { Ref: 'In' };
  return stack(
    {
      P: READERS.Value(SHAPES[row.shape](from)),
      R: READERS[row.property]({ 'Fn::GetAtt': ['P', row.attribute] }),
    },
    row.source === 'a reference' ? {} : { Parameters: { In: spec } }
  );
};
const valueOf = (h: Harness, row: Row): unknown => h.live.get('R')![row.property];

describe('an attribute that holds the secret its producer was sent', () => {
  it.each(rows)('$source, $shape, $attribute into $property, KMS $kms', async (row) => {
    const fresh = started(row.kms);
    await fresh.deploy(templateOf(row, 'other'));
    const h = started(row.kms);
    await h.deploy(templateOf(row, 'db'));
    const before = valueOf(h, row);
    vi.mocked(getLogger().warn).mockClear();
    await h.deploy(templateOf(row, 'other'));
    // Without the key nothing proves that a `NoEcho` value moved, and nothing is replaced for that.
    const kept =
      row.source === 'a NoEcho parameter' &&
      row.property === 'Endpoint' &&
      !row.kms;
    if (kept) {
      expect(valueOf(h, row)).toBe(before);
      expect(warned()).toContain('--recreate-via-cc-api R or --recreate-via-sdk-provider R');
    } else {
      expect(valueOf(h, row)).toBe(valueOf(fresh, row));
    }
    await h.deploy(templateOf(row, 'other'));
    // Without the key, a `NoEcho` value is sent again on every deploy.
    if (row.kms || row.source !== 'a NoEcho parameter') expect(h.sent).toEqual([]);
  });

  const inPlace = rows.filter(({ property }) => property === 'Value');
  it.each(inPlace)('refused once: $source, $shape, $attribute, KMS $kms', async (row) => {
    const fresh = started(row.kms);
    await fresh.deploy(templateOf(row, 'other'));
    const h = started(row.kms);
    await h.deploy(templateOf(row, 'db'));
    h.refused.add('R');
    await expect(h.deploy(templateOf(row, 'other'), { noRollback: true })).rejects.toThrow();
    h.refused.clear();
    const error = await h.deploy(templateOf(row, 'other')).then(
      () => undefined,
      (e: unknown) => String((e as { cause?: unknown }).cause ?? e)
    );
    // A value cdkd cannot read again is refused by name, never reported as unchanged.
    if (error === undefined) expect(valueOf(h, row)).toBe(valueOf(fresh, row));
    else expect(error).toContain(`Cannot resolve P.${row.attribute} for R`);
  });
});

describe('a piece of a NoEcho value whose text the template also spells', () => {
  const PIECE = VALUES['db']!.split('-')[1]!;
  const SPELLED = {
    'its own Default': {},
    'the Description of another resource': { description: `about ${PIECE}` },
    'the Description of the producer': { own: PIECE },
    'the Default of a public parameter': { shown: PIECE },
  };
  it.each(
    Object.entries(SPELLED).flatMap(([name, where]) =>
      [true, false].map((kms) => ({ name, where, kms }))
    )
  )('$name, KMS $kms', async ({ where, kms }) => {
    const { description, own, shown } = where as Record<string, string | undefined>;
    const template = (text: string): CloudFormationTemplate => {
      const producer = READERS.Value(SHAPES.piece({ Ref: 'In' }));
      return stack(
        {
          P: { ...producer, Properties: { ...producer.Properties, Description: own ?? 'd' } },
          ...(description && { Q: READERS.Value(description) }),
          ...Object.fromEntries(
            ATTRIBUTES.map((attribute) => {
              const reader = READERS.Value({ 'Fn::GetAtt': ['P', attribute] });
              return [
                `R${attribute}`,
                { ...reader, Properties: { ...reader.Properties, Description: text } },
              ];
            })
          ),
        },
        {
          Parameters: {
            In: { Type: 'String', NoEcho: true, Default: VALUES['db'] },
            ...(shown && { Shown: { Type: 'String', Default: shown } }),
          },
        }
      );
    };
    const h = started(kms);
    await h.deploy(template('a'));
    const { Description: _own, ...sent } = recordOf(h, 'P').properties!;
    const { Description: _back, ...returned } = recordOf(h, 'P').attributes!;
    expect(JSON.stringify([sent, returned])).not.toContain(PIECE);
    for (const attribute of ATTRIBUTES) {
      expect(JSON.stringify(recordOf(h, `R${attribute}`))).not.toContain(PIECE);
    }
    await h.deploy(template('a'));
    if (kms) expect(h.sent).toEqual([]);
    const edited = template('a');
    edited.Resources['P']!.Properties!['Description'] = 'edited';
    await h.deploy(edited);
    expect(h.sent).toContain('update P');
    expect(h.live.get('P')!['Description']).toBe('edited');
  });
});
