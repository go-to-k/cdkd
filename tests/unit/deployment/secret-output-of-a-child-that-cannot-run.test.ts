/**
 * A nested stack whose own inputs hold a credential AWS returns once cannot run again. An output of
 * it that is built of references still has a value to give a reader.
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
import { CHILD, secretSplitHarness, type Harness } from './_secret-split-harness.js';

Object.assign(VALUES, { db: 'alphaalpha-alphaone', other: 'bravobravo-bravotwo' });
const cut = (value: unknown): object => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', value] }] });
const child = {
  Parameters: { In: { Type: 'String' }, Key: { Type: 'String' } },
  Resources: { Inner: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Key' } } } },
  Outputs: { Piece: { Value: cut({ Ref: 'In' }) }, Key: { Value: { Ref: 'Key' } } },
} as unknown as CloudFormationTemplate;
const parent = (description: string, output: string, more: boolean): CloudFormationTemplate => {
  const reader = (text: string): object => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Child', `Outputs.${output}`] }, Description: text },
  });
  return {
    Resources: {
      AccessKey: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.nested.template.json' },
        Properties: {
          TemplateURL: 'https://s3.amazonaws.com/b/c.json',
          Parameters: { In: '{{resolve:secretsmanager:db}}', Key: { 'Fn::GetAtt': ['AccessKey', 'SecretAccessKey'] } },
        },
      },
      R: reader(description),
      ...(more && { N: reader('new') }),
    },
  } as unknown as CloudFormationTemplate;
};
const start = (): Harness => {
  const h = secretSplitHarness();
  h.repeats = true;
  h.echo = (properties) =>
    'UserName' in properties ? { ...properties, SecretAccessKey: 'keykeykey-keysecret' } : properties;
  return h;
};
const options = { captureObservedState: true };

describe.each([true, false])('a nested stack that cannot run again, KMS %s', (kms) => {
  it.each(['an edited reader', 'a new reader'])('%s of an output built of a reference', async (which) => {
    KMS.down = !kms;
    const h = start();
    await h.deploy(parent('a', 'Piece', false), options, child);
    expect(h.live.get('R')!['Value']).toBe('alphaalpha');
    const next = parent(which === 'a new reader' ? 'a' : 'b', 'Piece', which === 'a new reader');
    await h.deploy(next, options, child);
    expect(h.sent.filter((op) => !/ [RN]$/.test(op))).toEqual([]);
    expect(h.live.get(which === 'a new reader' ? 'N' : 'R')!['Value']).toBe('alphaalpha');
    expect(JSON.stringify([...h.states.values()])).not.toMatch(/alphaalpha|keykeykey/);
    expect(JSON.stringify(h.states.get(CHILD)!.outputs)).toContain('***');
    await h.deploy(next, options, child);
    expect(h.sent).toEqual([]);
  });

  it('refuses a reader of the credential itself', async () => {
    KMS.down = !kms;
    const h = start();
    await h.deploy(parent('a', 'Key', false), options, child);
    await expect(h.deploy(parent('a', 'Key', true), options, child)).rejects.toThrow();
    expect(h.sent).toEqual([]);
  });
});
