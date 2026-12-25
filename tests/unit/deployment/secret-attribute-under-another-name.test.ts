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
    const inClear = row.source === 'a reference' && row.shape === 'piece' && row.attribute === 'Url';
    // A piece inside longer text is recorded in the clear, and shows only once it is recorded.
    if (inClear) await h.deploy(templateOf(row, 'other'));
    // Whether a `NoEcho` value moved is not known at the plan, and nothing is replaced for that.
    // A piece of one is recorded in the clear, so it is compared by its value.
    const kept =
      row.source === 'a NoEcho parameter' &&
      row.property === 'Endpoint' &&
      row.attribute !== 'Value' &&
      row.shape !== 'piece';
    if (kept) {
      expect(valueOf(h, row)).toBe(before);
      expect(warned()).toContain('--replace-resource R');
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
