import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3tables: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: () => Promise.resolve({ Account: '111122223333' }) },
  }),
}));

import { S3TablesProvider } from '../../../src/provisioning/providers/s3-tables-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { createSecretMasker, SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';

const OFFENDING_NS = 'ns|with_separator';

function bagOf(...values: string[]): RecordedSecretValues {
  return new Map(values.map((v) => [v, `{{resolve:secretsmanager:${v}}}`]));
}

describe('composite-id masker threading (issue #2176)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('S3Tables Namespace create: the refusal masks the segment value', async () => {
    const provider = new S3TablesProvider();
    const maskSecrets = createSecretMasker(bagOf(OFFENDING_NS));

    expect.assertions(2);
    await provider
      .create(
        'Ns',
        'AWS::S3Tables::Namespace',
        { TableBucketARN: 'arn:aws:s3tables:us-east-1:111122223333:bucket/b', Namespace: OFFENDING_NS },
        { maskSecrets }
      )
      .then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: Error) => {
          expect(error.message).not.toContain(OFFENDING_NS);
          expect(error.message).toContain(`namespace '${SECRET_MASK}'`);
        }
      );
  });

  it('leaves a NON-secret segment alone — negative control', async () => {
    const provider = new S3TablesProvider();
    const maskSecrets = createSecretMasker(bagOf('an-unrelated-secret'));

    await provider
      .create(
        'Ns',
        'AWS::S3Tables::Namespace',
        { TableBucketARN: 'arn:aws:s3tables:us-east-1:111122223333:bucket/b', Namespace: OFFENDING_NS },
        { maskSecrets }
      )
      .then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: Error) => {
          expect(error.message).toContain(`namespace '${OFFENDING_NS}'`);
        }
      );
  });

  it('is unmasked with no context — the back-compatible default', async () => {
    const provider = new S3TablesProvider();
    await provider
      .create('Ns', 'AWS::S3Tables::Namespace', {
        TableBucketARN: 'arn:aws:s3tables:us-east-1:111122223333:bucket/b',
        Namespace: OFFENDING_NS,
      })
      .then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: Error) => {
          expect(error.message).toContain(`namespace '${OFFENDING_NS}'`);
        }
      );
  });

  it('EC2 Route create: the refusal masks the destination segment', async () => {
    const provider = new EC2Provider();
    const offending = '10.0.0.0/16|extra';
    const maskSecrets = createSecretMasker(bagOf(offending));

    expect.assertions(2);
    await provider
      .create(
        'Rt',
        'AWS::EC2::Route',
        { RouteTableId: 'rtb-123', DestinationCidrBlock: offending, GatewayId: 'igw-1' },
        { maskSecrets }
      )
      .then(
        () => {
          throw new Error('expected a refusal');
        },
        (error: Error) => {
          expect(error.message).not.toContain(offending);
          expect(error.message).toContain(SECRET_MASK);
        }
      );
  });
});
