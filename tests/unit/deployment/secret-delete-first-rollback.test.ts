/** A reader of a piece of a secret whose replacement failed after the old copy was deleted. */
import { expect, it, vi } from 'vite-plus/test';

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
        SecretString: 'alphaalpha-alphaone',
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
import { secretSplitHarness } from './_secret-split-harness.js';

await loadProviderClasses();

it('is created again with the piece it was sent', async () => {
  const h = Object.assign(secretSplitHarness(), { readsBack: true, repeats: true });
  h.physicalIdOf = (properties) => properties['QueueName'] as string | undefined;
  h.stack = 's';
  const template = (FifoQueue: boolean) => ({
    Resources: {
      A: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Type: 'String', Value: '{{resolve:secretsmanager:db}}' },
      },
      R: {
        Type: 'AWS::SQS::Queue',
        Properties: {
          QueueName: 'fixed',
          FifoQueue,
          KmsMasterKeyId: {
            'Fn::Select': [1, { 'Fn::Split': ['-', { 'Fn::GetAtt': ['A', 'Value'] }] }],
          },
        },
      },
    },
  });
  await h.deploy(template(false) as never, {});
  h.refusedOnceDeleted.add('R');
  await expect(
    h.deploy(template(true) as never, { noRollback: true, replace: true })
  ).rejects.toThrow();
  expect([...h.copies.keys()]).not.toContain('fixed');
  h.refusedOnceDeleted.clear();
  await h.rollback({ revertFailed: true, force: true });
  expect(h.copies.get('fixed')).toMatchObject({
    QueueName: 'fixed',
    FifoQueue: false,
    KmsMasterKeyId: 'alphaone',
  });
  expect(JSON.stringify([...h.states])).not.toMatch(/alphaone/);
});
