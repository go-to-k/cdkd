/** Records an older cdkd wrote, and what else must not move or hide a secret read through GetAtt. */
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
import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';

Object.assign(VALUES, {
  db: 'alphaalpha-alphaone',
  other: 'bravobravo-bravotwo',
  api: 'deltadelta-deltaone',
  pin: 'q7z',
});
const DB = '{{resolve:secretsmanager:db}}';
const OTHER = '{{resolve:secretsmanager:other}}';
const API = '{{resolve:secretsmanager:api}}';
const join = (...items: unknown[]): unknown => ({ 'Fn::Join': ['/', items] });
const cut = (value: unknown): unknown => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });
const attribute = (id: string): unknown => ({ 'Fn::GetAtt': [id, 'Value'] });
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
const started = (): Harness => {
  const h = secretSplitHarness();
  h.repeats = true;
  KMS.down = false;
  vi.mocked(getLogger().warn).mockClear();
  return h;
};
const recordOf = (h: Harness, id: string, name = PARENT) => h.states.get(name)!.resources[id]!;
const warned = (): string =>
  vi.mocked(getLogger().warn).mock.calls.map(([line]) => String(line)).join('\n');
/** As a cdkd that recorded no text of the whole value wrote it. */
const withoutTexts = (h: Harness): void => {
  for (const state of h.states.values()) {
    for (const record of Object.values(state.resources)) {
      delete record.maskedPropertySpelledFingerprints;
    }
  }
};

describe('a secret an older cdkd recorded in the clear', () => {
  it.each(PROPERTIES)('%s: beside the reference to another one, nothing is sent', async (property) => {
    const template = stack({ W: READERS.Value(DB), J: READERS[property](join(attribute('W'), API)) });
    const h = started();
    await h.deploy(template);
    const record = recordOf(h, 'J');
    record.properties[property] = `${VALUES['db']}/${API}`;
    delete record.maskedPropertyFingerprints;
    delete record.maskedPropertyInputFingerprints;
    delete record.maskedPropertySpelledFingerprints;

    await h.deploy(template);
    expect(h.sent).toEqual([]);
    expect(JSON.stringify([...h.states])).not.toContain('alphaalpha');
    await h.deploy(template);
    expect(h.sent).toEqual([]);
  });

  it('a value that is not the current one is sent', async () => {
    const template = stack({ W: READERS.Value(DB), J: READERS.Value(join(attribute('W'), API)) });
    const h = started();
    await h.deploy(template);
    const record = recordOf(h, 'J');
    record.properties['Value'] = `${VALUES['other']}/${API}`;
    delete record.maskedPropertyFingerprints;
    delete record.maskedPropertyInputFingerprints;
    delete record.maskedPropertySpelledFingerprints;
    await h.deploy(template);
    expect(h.sent).toEqual(['update J']);
  });

  it.each(PROPERTIES)('%s: a piece the parent passed is masked, not sent', async (property) => {
    const child = stack(
      { W: READERS[property]({ Ref: 'In' }), Z: READERS.Value({ Ref: 'Plain' }) },
      { Parameters: { In: { Type: 'String' }, Plain: { Type: 'String' } } }
    );
    const parent = (plain: string): CloudFormationTemplate =>
      stack({
        Child: {
          Type: 'AWS::CloudFormation::Stack',
          Properties: { TemplateURL: 'u', Parameters: { In: cut(DB), Plain: plain } },
        },
      });
    const h = started();
    await h.deploy(parent('one'), {}, child);
    const record = recordOf(h, 'W', CHILD);
    record.properties[property] = 'alphaalpha';
    delete record.maskedPropertyFingerprints;
    delete record.maskedPropertyInputFingerprints;
    delete record.maskedPropertySpelledFingerprints;
    delete record.noEchoValueMacs;

    await h.deploy(parent('two'), {}, child);
    expect(h.sent).toEqual(['update Z']);
    expect(recordOf(h, 'W', CHILD).properties[property]).toBe('***');
  });
});

describe('a stamp that does not cover the producer, whose producer this deploy changes', () => {
  const template = (secret: string, property: Property): CloudFormationTemplate =>
    stack({ W: READERS.Value(join(secret, API)), J: READERS[property](join(attribute('W'), API)) });
  const older = async (h: Harness, property: Property): Promise<void> => {
    await h.deploy(template(DB, property));
    withoutTexts(h);
    const record = recordOf(h, 'J') as unknown as Record<string, Record<string, string>>;
    const text = record['maskedPropertyFingerprints']![property]!;
    record['maskedPropertyInputFingerprints'] = { [property]: `inputs-sha256:unproven+${text}` };
  };

  it('sends a property AWS updates', async () => {
    const h = started();
    await older(h, 'Value');
    await h.deploy(template(OTHER, 'Value'));
    expect(h.sent).toEqual(['update W', 'update J']);
  });

  it('replaces nothing, and says how to', async () => {
    const h = started();
    await older(h, 'Endpoint');
    for (const sent of [['update W'], []]) {
      vi.mocked(getLogger().warn).mockClear();
      await h.deploy(template(OTHER, 'Endpoint'));
      expect(h.sent).toEqual(sent);
      expect(warned()).toContain('--replace-resource J');
    }
  });
});

it.each(PROPERTIES)('%s: moved text beside a part AWS returns is no proof', async (property) => {
  const child = stack(
    { W: READERS[property]({ Ref: 'In' }) },
    { Parameters: { In: { Type: 'String' } } }
  );
  const parent = (id: string): CloudFormationTemplate =>
    stack({
      A: READERS.Value('a'),
      B: READERS.Value('b'),
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: {
          TemplateURL: 'u',
          Parameters: { In: join({ 'Fn::GetAtt': [id, 'Arn'] }, cut(DB)) },
        },
      },
    });
  const h = started();
  h.echo = (properties) => ({ ...properties, Arn: 'arn:one' });
  KMS.down = true;
  await h.deploy(parent('A'), {}, child);
  await h.deploy(parent('B'), {}, child);
  expect(h.sent).toEqual(property === 'Value' ? ['update W'] : []);
});

describe('a record without the text of the whole value', () => {
  it.each([true, false])('an unchanged deploy adds it once, and a change adds none: %s', async (same) => {
    const template = (secret: string, z: string): CloudFormationTemplate =>
      stack({ W: READERS.Value(secret), J: READERS.Value(cut(attribute('W'))), Z: READERS.Value(z) });
    const h = started();
    await h.deploy(template(DB, 'one'));
    const before = recordOf(h, 'J').maskedPropertySpelledFingerprints;
    withoutTexts(h);
    await h.deploy(template(DB, same ? 'one' : 'two'));
    expect(h.sent).toEqual(same ? [] : ['update Z']);
    expect(recordOf(h, 'J').maskedPropertySpelledFingerprints).toEqual(same ? before : undefined);
    const { saves } = h;
    if (same) await h.deploy(template(DB, 'one'));
    expect(h.saves).toBe(saves);
  });
});

it('a public part of the producer beside a parameter that holds a secret reaches the reader', async () => {
  const template = (part: string): CloudFormationTemplate =>
    stack(
      { W: READERS.Value(join({ Ref: 'Db' }, part)), J: READERS.Value(join(attribute('W'), API)) },
      { Parameters: { Db: { Type: 'String', Default: DB } } }
    );
  for (const forget of [false, true]) {
    const h = started();
    await h.deploy(template('x'));
    if (forget) withoutTexts(h);
    await h.deploy(template('y'));
    expect(h.sent).toEqual(['update W', 'update J']);
    expect(h.live.get('J')!['Value']).toBe(`${VALUES['db']}/y/${VALUES['api']}`);
  }
});

it('a masked producer whose attribute an older cdkd kept as references is read again', async () => {
  const template = (part: string): CloudFormationTemplate =>
    stack(
      {
        W: READERS.Value(join({ Ref: 'Db' }, API)),
        J: READERS.Value(join(attribute('W'), part)),
      },
      { Parameters: { Db: { Type: 'String', Default: DB } } }
    );
  const h = started();
  await h.deploy(template('x'));
  expect(recordOf(h, 'W').properties['Value']).toBe('***');
  recordOf(h, 'W').attributes!['Value'] = `${DB}/${API}`;
  await h.deploy(template('y'));
  expect(h.sent).toEqual(['update J']);
  expect(h.live.get('J')!['Value']).toBe(`${VALUES['db']}/${VALUES['api']}/y`);
});

it('a piece cut from a recorded attribute under another name is masked', async () => {
  const template = (make: (value: unknown) => unknown): CloudFormationTemplate =>
    stack({ W: READERS.Value(DB), J: READERS.Value(make({ 'Fn::GetAtt': ['W', 'Alias'] })) });
  const h = started();
  h.echo = (properties) => ({ ...properties, Alias: properties['Value'] });
  await h.deploy(template((value) => value));
  await h.deploy(template(cut));
  expect(h.sent).toEqual(['update J']);
  expect(h.live.get('J')!['Value']).toBe('alphaalpha');
  await h.deploy(template(cut));
  expect(h.sent).toEqual([]);
  expect(JSON.stringify([...h.states])).not.toContain('alphaalpha');
});

it('a whole secret too short to search for is masked in the attributes of its reader', async () => {
  const pin = '{{resolve:secretsmanager:pin}}';
  const h = started();
  await h.deploy(stack({ W: READERS.Value(pin), J: READERS.Value(attribute('W')) }));
  expect(h.live.get('J')!['Value']).toBe('q7z');
  expect(recordOf(h, 'J').attributes!['Value']).toBe('***');
  expect(JSON.stringify([...h.states])).not.toContain('q7z');
});
