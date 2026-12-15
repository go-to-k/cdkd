import { afterEach, describe, expect, it } from 'vite-plus/test';
import { ACCOUNT, record, setOutputOverrides, type Outcome } from './sdk-wire-harness.js';
import { EmulatorSecretTargetAttachmentProvider } from '../../../src/provisioning/providers/secretsmanager-secret-target-attachment-provider.js';

/**
 * `AWS::SecretsManager::SecretTargetAttachment` on AWS Emulator only
 * (go-to-k/cdkd#8349). The provider's one write is `PutSecretValue`, whose
 * body is the merged secret, so the runner pins that request directly rather
 * than probing template bags (the template's three keys are all read, never
 * sent).
 */
export const SECRET_TARGET_ATTACHMENT_CASES = [
  {
    resourceType: 'AWS::SecretsManager::SecretTargetAttachment',
    provider: () => new EmulatorSecretTargetAttachmentProvider(),
  },
];

export function describeSecretTargetAttachmentWire(
  cases: typeof SECRET_TARGET_ATTACHMENT_CASES
): void {
  describe.each(cases)('$resourceType SDK wire', ({ provider, resourceType }) => {
    const arn = `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:wire-AbCdEf`;
    const credentials = { username: 'wire', password: 'wire-password' };
    const cluster = { engine: 'postgres', host: 'wire.local', port: 5432, dbClusterIdentifier: 'wire-db' };

    function arm(value: Record<string, unknown>): void {
      setOutputOverrides({
        GetSecretValueCommand: () => ({ ARN: arn, SecretString: JSON.stringify(value) }),
        DescribeDBClustersCommand: () => ({
          DBClusters: [{ Engine: 'aurora-postgresql', Endpoint: 'wire.local', Port: 5432 }],
        }),
      });
    }

    /** Each write as its command and JSON body, the SDK's idempotency token left out. */
    function writes(outcome: Outcome): [string, Record<string, unknown>][] {
      if (outcome.threw) throw new Error(outcome.message);
      return outcome.wire
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const request = JSON.parse(line) as unknown[];
          const body = JSON.parse(request.at(-1) as string) as Record<string, unknown>;
          delete body['ClientRequestToken'];
          return [request[0] as string, body];
        });
    }

    afterEach(() => setOutputOverrides(undefined));

    it('writes the merged secret as a new version, addressed by its ARN', async () => {
      arm(credentials);
      const result = await record(() =>
        provider().create('L', resourceType, {
          SecretId: 'wire',
          TargetId: 'wire-db',
          TargetType: 'AWS::RDS::DBCluster',
        })
      );
      expect(writes(result)).toEqual([
        [
          'PutSecretValueCommand',
          { SecretId: arn, SecretString: JSON.stringify({ ...credentials, ...cluster }) },
        ],
      ]);
    });

    it('removes the connection keys on delete', async () => {
      arm({ ...credentials, ...cluster });
      const result = await record(() =>
        provider().delete('L', arn, resourceType, { TargetType: 'AWS::RDS::DBCluster' })
      );
      expect(writes(result)).toEqual([
        ['PutSecretValueCommand', { SecretId: arn, SecretString: JSON.stringify(credentials) }],
      ]);
    });
  });
}
