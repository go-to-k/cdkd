/**
 * A reader that is owed an access key's secret holds other secrets too: it is left unsent only
 * where each of those is proven to be the one AWS holds.
 */
import { expect, it, vi } from 'vite-plus/test';

const VALUES: Record<string, string> = vi.hoisted(() => ({}));
const EARLIER: Record<string, string> = vi.hoisted(() => ({}));
const KMS = vi.hoisted(() => ({ down: false }));
const ROTATED = vi.hoisted(() => 'deltadelta-deltaone');
const WARNED = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: (text: string) => void WARNED.push(text),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        const now = VALUES[input.SecretId]!;
        if (now !== ROTATED) EARLIER[input.SecretId] = now;
        const first = now !== ROTATED || input.VersionId?.endsWith('1') === true;
        return {
          SecretString: first ? EARLIER[input.SecretId] : now,
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${first ? 1 : 2}`,
        };
      },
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
import { secretSplitHarness } from './_secret-split-harness.js';

Object.assign(VALUES, { db: 'alphaalpha-alphaone', other: 'bravobravo-bravotwo' });

type Which = 'db' | 'other';
const attr = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const KINDS = ['parameter', 'joined parameter', 'parameter joined to the key', 'reference joined to the key'];
const ROWS = KINDS.flatMap((kind) =>
  [false, true].flatMap((nested) =>
    [true, false].flatMap((kms) =>
      ['refused', 'lost'].flatMap((failure) =>
        (['db', 'other'] as const).map((next) => ({ kind, nested, kms, failure, next }))
      )
    )
  )
);

it.each(ROWS)('$kind, nested $nested, KMS $kms, $failure, then $next', async (row) => {
  const { kind, nested, kms, failure, next } = row;
  KMS.down = !kms;
  const h = secretSplitHarness();
  let minted = 0;
  h.echo = (p) =>
    'Serial' in p ? { ...p, SecretAccessKey: `alphaalpha-key${(minted += 1)}` } : p;
  const isReference = kind.startsWith('reference');
  const deploy = async (Serial: number, w: Which, options: object = {}): Promise<string> => {
    WARNED.length = 0;
    const text = `{{resolve:secretsmanager:${w}}}`;
    const key = attr('K', 'SecretAccessKey');
    const other = isReference && !nested ? text : { Ref: 'S' };
    const b =
      kind === 'parameter'
        ? other
        : { 'Fn::Join': ['|', [kind === 'joined parameter' ? 'x' : key, other]] };
    const top = isReference
      ? {}
      : { Parameters: { S: { Type: 'String', NoEcho: true, Default: VALUES[w]! } } };
    const Resources = {
      K: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u', Serial } },
      R: {
        Type: 'AWS::Lambda::Function',
        Properties: { Role: 'r', Environment: { Variables: { a: key, b } } },
      },
    };
    const Child = {
      Type: 'AWS::CloudFormation::Stack',
      Properties: {
        TemplateURL: `https://s3.amazonaws.com/b/${Serial}.json`,
        Parameters: { S: isReference ? text : { Ref: 'S' } },
      },
    };
    const inner = {
      Parameters: { S: { Type: 'String', ...(!isReference && { NoEcho: true }) } },
      Resources,
    };
    const [parent, child] = nested ? [{ ...top, Resources: { Child } }, inner] : [{ ...top, Resources }];
    try {
      await h.deploy(parent as CloudFormationTemplate, { captureObservedState: true, ...options }, child as CloudFormationTemplate);
      return '';
    } catch (error) {
      return (error as Error).message;
    }
  };
  expect(await deploy(1, 'db')).toBe('');
  const fault = failure === 'lost' ? h.appliedThenFailed : h.refused;
  fault.add('R');
  expect(await deploy(2, 'db', { noRollback: true })).not.toBe('');
  fault.clear();

  for (let deployed = 0; deployed < 2; deployed++) {
    const error = await deploy(2, next);
    const held = JSON.stringify(h.live.get('R')).includes(VALUES[next]!);
    expect(error !== '' || held, 'another secret stays behind in a deploy that succeeds').toBe(true);
    if (error === '') expect(WARNED.join('\n')).toMatch(/\bR\b/);
  }
});
