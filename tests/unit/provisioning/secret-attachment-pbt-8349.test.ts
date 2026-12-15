/**
 * Property twin of `specs/tla/secret-attachment` (`SecretMatchesSurvivor`,
 * go-to-k/cdkd#8349): two attachment records on one secret — a construct
 * renamed, so the new record's create runs first — then the deploy's cleanup
 * deletes the old record, or its rollback deletes the new one. Whatever the
 * two target types and whatever else the secret holds, the secret ends with
 * the surviving record's attachment exactly, the user's own keys untouched.
 * When the survivor's target cannot be read, the delete fails and writes
 * nothing (`FailedWritesNothing`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';
import type { ResourceState } from '../../../src/types/state.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8349);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);

/** The fake AWS: one secret's JSON text, and each target's endpoint by id. */
const aws = vi.hoisted(() => ({ secret: '{}', unreadId: '' }));
const send = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const id = String(
      cmd.input['DBClusterIdentifier'] ??
        cmd.input['DBInstanceIdentifier'] ??
        cmd.input['ClusterIdentifier'] ??
        ''
    );
    const endpoint = { Address: `${id}.local`, Port: id.length };
    const namespace = String(cmd.input['namespaceName'] ?? '');
    if (aws.unreadId !== '' && (id === aws.unreadId || namespace === aws.unreadId)) {
      throw Object.assign(new Error('denied'), { name: 'AccessDeniedException', $metadata: {} });
    }
    switch (cmd.constructor.name) {
      case 'GetSecretValueCommand':
        return { ARN: 'secret-arn', SecretString: aws.secret };
      case 'PutSecretValueCommand':
        aws.secret = String(cmd.input['SecretString']);
        return {};
      case 'DescribeDBClustersCommand':
        return { DBClusters: [{ Engine: 'aurora-postgresql', Endpoint: endpoint.Address, Port: endpoint.Port }] };
      case 'DescribeDBInstancesCommand':
        return { DBInstances: [{ Engine: 'mysql', Endpoint: endpoint }] };
      case 'DescribeClustersCommand':
        return { Clusters: [{ Endpoint: endpoint }] };
      case 'ListWorkgroupsCommand':
        return {
          workgroups: ['ns-a', 'ns-b'].map((n) => ({
            namespaceName: n,
            endpoint: { address: `${n}.local`, port: n.length },
          })),
        };
      default:
        return {};
    }
  })
);
const fake = () => ({ send, config: { region: async () => 'us-east-1' } });
vi.mock('@aws-sdk/client-secrets-manager', async (orig) => ({
  ...(await orig<typeof import('@aws-sdk/client-secrets-manager')>()),
  SecretsManagerClient: function SecretsManagerClient() {
    return fake();
  },
}));
vi.mock('@aws-sdk/client-rds', async (orig) => ({
  ...(await orig<typeof import('@aws-sdk/client-rds')>()),
  RDSClient: function RDSClient() {
    return fake();
  },
}));
vi.mock('@aws-sdk/client-docdb', async (orig) => ({
  ...(await orig<typeof import('@aws-sdk/client-docdb')>()),
  DocDBClient: function DocDBClient() {
    return fake();
  },
}));
vi.mock('@aws-sdk/client-redshift', async (orig) => ({
  ...(await orig<typeof import('@aws-sdk/client-redshift')>()),
  RedshiftClient: function RedshiftClient() {
    return fake();
  },
}));
vi.mock('@aws-sdk/client-redshift-serverless', async (orig) => ({
  ...(await orig<typeof import('@aws-sdk/client-redshift-serverless')>()),
  RedshiftServerlessClient: function RedshiftServerlessClient() {
    return fake();
  },
}));

const { EmulatorSecretTargetAttachmentProvider, attachmentKeys } = await import(
  '../../../src/provisioning/providers/secretsmanager-secret-target-attachment-provider.js'
);

const TYPE = 'AWS::SecretsManager::SecretTargetAttachment';
const TARGET_TYPES = [
  'AWS::RDS::DBCluster',
  'AWS::RDS::DBInstance',
  'AWS::DocDB::DBCluster',
  'AWS::DocDB::DBInstance',
  'AWS::Redshift::Cluster',
  'AWS::RedshiftServerless::Namespace',
];
const props = (targetType: string, targetId: string) => ({
  SecretId: 'db',
  TargetType: targetType,
  TargetId: targetId,
});
const record = (p: Record<string, unknown>): ResourceState =>
  ({ resourceType: TYPE, physicalId: 'secret-arn', properties: p, attributes: {}, dependencies: [] }) as ResourceState;
const view = (records: Record<string, ResourceState>): StackRecordsView =>
  ({ live: () => Object.entries(records), survivors: () => Object.entries(records) }) as unknown as StackRecordsView;

beforeEach(() => setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' })));
afterEach(() => setAwsEndpointOverrideSource(undefined));

describe('a renamed secret attachment keeps the survivor (#8349, SecretMatchesSurvivor)', () => {
  it('ends with exactly the surviving record attached', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...TARGET_TYPES),
        fc.constantFrom(...TARGET_TYPES),
        fc.constantFrom('cleanup', 'rollback'),
        fc.dictionary(fc.constantFrom('username', 'password', 'dbname', 'note'), fc.string()),
        fc.boolean(),
        async (oldType, newType, outcome, own, unread) => {
          aws.unreadId = '';
          const provider = new EmulatorSecretTargetAttachmentProvider();
          const oldProps = props(oldType, 'ns-a');
          const newProps = props(newType, 'ns-b');
          // The old record's attachment, then the renamed record's create.
          aws.secret = JSON.stringify(own);
          await provider.create('Old', TYPE, oldProps);
          const expectedFor = (p: Record<string, unknown>) => {
            aws.secret = JSON.stringify(own);
            return provider.create('Probe', TYPE, p).then(() => JSON.parse(aws.secret) as Record<string, unknown>);
          };
          const survivorProps = outcome === 'cleanup' ? newProps : oldProps;
          const expected = await expectedFor(survivorProps);
          // Replay the real sequence.
          aws.secret = JSON.stringify(own);
          await provider.create('Old', TYPE, oldProps);
          await provider.create('New', TYPE, newProps);
          const afterCreate = aws.secret;
          aws.unreadId = unread ? String(survivorProps.TargetId) : '';
          const run =
            outcome === 'cleanup'
              ? withStackRecords(view({ New: record(newProps) }), () =>
                  provider.delete('Old', 'secret-arn', TYPE, oldProps)
                )
              : withStackRecords(view({ Old: record(oldProps) }), () =>
                  provider.delete('New', 'secret-arn', TYPE, newProps)
                );
          if (unread) {
            await expect(run).rejects.toThrow(/still attaches the secret/);
            expect(aws.secret).toBe(afterCreate);
            return;
          }
          await run;
          const final = JSON.parse(aws.secret) as Record<string, unknown>;
          // Keys the user owns that no attachment writes are untouched.
          const written = new Set(attachmentKeys(undefined));
          for (const [key, value] of Object.entries(own)) {
            if (!written.has(key)) expect(final[key]).toBe(value);
          }
          expect(final).toEqual(expected);
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
