/** What is cut from, or built of, a nested stack's output that holds a secret is masked in every record. */
import { expect, it, vi } from 'vite-plus/test';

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
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness } from './_secret-split-harness.js';

await loadProviderClasses();

const SECRET = 'alphaalpha-alphaone-alphatwo';
VALUES['db'] = SECRET;
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const ssm = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const cut = (at: number, by: string, from: unknown): object => ({
  'Fn::Select': [at, { 'Fn::Split': [by, from] }],
});
const reference = '{{resolve:secretsmanager:db}}';
const OUTPUTS: Record<string, object> = {
  Value: attr('P', 'Value'),
  Url: attr('P', 'Url'),
  Alias: attr('P', 'Alias'),
  'the parameter': { Ref: 'In' },
};
const PASSED: Record<string, unknown> = {
  'a reference': reference,
  'a NoEcho parameter': { Ref: 'S' },
  'a piece': cut(1, '-', reference),
};
const SHAPES: Record<string, (value: unknown) => unknown> = {
  piece: (value) => cut(1, '-', value),
  'last piece': (value) => cut(1, 'aal', value),
  whole: (value) => value,
  'Fn::Base64': (value) => ({ 'Fn::Base64': value }),
  'Fn::Join': (value) => ({ 'Fn::Join': ['', ['x', value]] }),
};
const ROWS = Object.keys(OUTPUTS).flatMap((output) =>
  Object.keys(PASSED).flatMap((passed) => Object.keys(SHAPES).map((shape) => ({ output, passed, shape })))
);

it.each(ROWS)('$output of $passed, read as $shape', async ({ output, passed, shape }) => {
  KMS.down = false;
  const h = secretSplitHarness();
  h.echo = (p) =>
    'Value' in p ? { ...p, Alias: p['Value'], Url: `https://h/${String(p['Value'])}` } : p;
  const noEcho = passed === 'a NoEcho parameter';
  const parent = (text: string): object => ({
    ...(noEcho && { Parameters: { S: { Type: 'String', NoEcho: true, Default: SECRET } } }),
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: 'https://s3.amazonaws.com/b/a.json', Parameters: { In: PASSED[passed] } },
      },
      T: ssm(SHAPES[shape]!(attr('Child', 'Outputs.O')), text),
      Y: ssm(attr('T', 'Alias'), text),
      V: ssm(attr('T', 'Url'), text),
    },
  });
  const child = {
    Parameters: { In: { Type: 'String', ...(noEcho && { NoEcho: true }) } },
    Resources: { P: ssm({ Ref: 'In' }) },
    Outputs: { O: { Value: OUTPUTS[output] } },
  };
  const pieces = SECRET.split('-');
  const secrets = [...pieces, ...pieces.map((text) => Buffer.from(text).toString('base64').slice(0, 8))];
  for (const text of ['a', 'b']) {
    // An index past the end of a piece is no template any deploy accepts.
    try {
      await h.deploy(parent(text) as CloudFormationTemplate, { captureObservedState: true }, child as CloudFormationTemplate);
    } catch (error) {
      expect((error as Error).message + String((error as Error).cause)).not.toContain('alpha');
    }
    const states = JSON.stringify([...h.states.values()]);
    expect(secrets.filter((secret) => states.includes(secret))).toEqual([]);
  }
});
