/** Without the KMS key nothing proves that a `NoEcho` value stayed: AWS is asked, not sent it again. */
import { expect, it, vi } from 'vite-plus/test';
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeKMSClient {
    async send(): Promise<unknown> {
      throw Object.assign(new Error('no'), { name: 'AccessDeniedException' });
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { GRANDCHILD_PATH, secretSplitHarness } from './_secret-split-harness.js';

const Out = { 'Fn::GetAtt': ['Child', 'Outputs.Out'] };
const parameter = (value: unknown): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value: value },
});
const nested = (value: unknown, extra: object = {}): object => ({
  Type: 'AWS::CloudFormation::Stack',
  ...extra,
  Properties: { TemplateURL: 'u', Parameters: { In: value } },
});
const PIECE = { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'In' }] }] };
const rows = [1, 2].flatMap((depth) =>
  [{ Ref: 'In' }, PIECE].flatMap((value) =>
    ['Value', 'Url'].map((attribute) => ({ depth, value, attribute }))
  )
);

it.each(rows)('depth $depth, $value, $attribute: unchanged deploys send nothing', async (row) => {
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = (sent) => ({ ...sent, Url: `https://${String(sent['Value'])}@h` });
  const Parameters = { In: { Type: 'String', NoEcho: true } };
  const inner = {
    Parameters,
    Resources: { P: parameter(row.value) },
    Outputs: { Out: { Value: { 'Fn::GetAtt': ['P', row.attribute] } } },
  } as unknown as CloudFormationTemplate;
  const asset = { Metadata: { 'aws:asset:path': GRANDCHILD_PATH } };
  const middle = {
    Parameters,
    Resources: { Child: nested({ Ref: 'In' }, asset) },
    Outputs: { Out: { Value: Out } },
  } as unknown as CloudFormationTemplate;
  const root = {
    Parameters: { Np: { Type: 'String', NoEcho: true, Default: 'x' } },
    Resources: { Child: nested({ Ref: 'Np' }), R: parameter(Out) },
  } as unknown as CloudFormationTemplate;
  const deploy = (Np: string): Promise<void> =>
    h.deploy(root, { parameters: { Np } }, row.depth === 1 ? inner : middle, inner);
  await deploy('nnbbvv-ccxxzz');
  for (let i = 0; i < 3; i++) {
    await deploy('nnbbvv-ccxxzz');
    expect(h.sent).toEqual([]);
  }
  await deploy('ggddss-ccxxzz');
  expect(h.sent).toEqual(['update P', 'update R']);
  expect(String(h.live.get('R')!['Value'])).toContain('ggddss');
});
