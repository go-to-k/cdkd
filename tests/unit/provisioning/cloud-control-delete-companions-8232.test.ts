import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8232: an ordinary delete of a type whose service created
 * resources on the user's behalf (an `AWS::Logs::Integration`'s OpenSearch
 * Serverless collection and policies) leaves them, as CloudFormation does.
 * cdkd reads what identifies them BEFORE the delete and, once it succeeded,
 * warns naming each with the command that deletes it.
 */

const calls = vi.hoisted(() => [] as string[]);
const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockLogsSend = vi.hoisted(() => vi.fn());
const mockLambdaSend = vi.hoisted(() => vi.fn());
const mockEc2Send = vi.hoisted(() => vi.fn());
const mockEfsSend = vi.hoisted(() => vi.fn());
const built = vi.hoisted(() => [] as string[]);
const warnSpy = vi.hoisted(() => vi.fn());
const ccRegion = vi.hoisted(() => ({ value: 'us-east-1' }));
// The delete's identity (the Cloud Control client's) vs the ambient one.
const ccCredentials = vi.hoisted(() => async () => ({ accessKeyId: 'A', secretAccessKey: 'a' }));
const ambientCredentials = vi.hoisted(() => async () => ({ accessKeyId: 'B', secretAccessKey: 'b' }));
const builtCredentials = vi.hoisted(() => [] as unknown[]);

vi.mock('../../../src/utils/ambient-client-defaults.js', () => ({
  ambientClientDefaults: () => ({ credentials: ambientCredentials }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve(ccRegion.value), credentials: ccCredentials },
    },
    // The failed-CREATE remnant sweep's Lambda client (remnant-companions.ts).
    lambda: {
      send: (cmd: unknown) => mockLambdaSend(cmd),
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

function fakeClient(name: string, send: (cmd: unknown) => unknown) {
  return class {
    config: { region: string; credentials?: unknown };
    constructor(config: { region: string; credentials?: unknown }) {
      built.push(`${name}@${config.region}`);
      builtCredentials.push(config.credentials);
      this.config = config;
    }
    send(cmd: unknown) {
      calls.push((cmd as { constructor: { name: string } }).constructor.name);
      return send(cmd);
    }
  };
}

vi.mock('@aws-sdk/client-cloudwatch-logs', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  CloudWatchLogsClient: fakeClient('logs', (c) => mockLogsSend(c)),
}));
vi.mock('@aws-sdk/client-lambda', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  LambdaClient: fakeClient('lambda', (c) => mockLambdaSend(c)),
}));
vi.mock('@aws-sdk/client-ec2', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  EC2Client: fakeClient('ec2', (c) => mockEc2Send(c)),
}));
vi.mock('@aws-sdk/client-efs', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  EFSClient: fakeClient('efs', (c) => mockEfsSend(c)),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({ child: () => child, debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn() }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import {
  captureDeleteCompanions,
  COMPANION_RETRY_REUSE_MS,
} from '../../../src/provisioning/cloud-control/delete-companions.js';

const INTEGRATION = 'AWS::Logs::Integration';

const DETAILS = {
  integrationName: 'my-int',
  integrationType: 'OPENSEARCH',
  integrationStatus: 'ACTIVE',
  integrationDetails: {
    openSearchIntegrationDetails: {
      dataSource: { dataSourceName: 'cloudwatch_logs_mxlw5gtrz4' },
      application: { applicationId: 'evbgchmviparv5ilj9ba' },
      collection: {
        collectionArn: 'arn:aws:aoss:us-east-1:123456789012:collection/i5qq39p3fme1khthqjed',
      },
      encryptionPolicy: { policyName: 'cloudwatch-logs-e-mxlw5gtrz4' },
      networkPolicy: { policyName: 'cloudwatch-logs-n-mxlw5gtrz4' },
      accessPolicy: { policyName: 'cloudwatch-logs-mxlw5gtrz4' },
      lifecyclePolicy: { policyName: 'cloudwatch-logs-mxlw5gtrz4' },
    },
  },
};

function warnings(): string[] {
  return warnSpy.mock.calls.map((c) => String(c[0]));
}

function ccSucceeds(model?: Record<string, unknown>, deleteFails = false): void {
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    calls.push(name);
    if (name === 'DeleteResourceCommand') {
      if (deleteFails) {
        return Promise.reject(
          Object.assign(new Error('Access denied'), { name: 'AccessDeniedException' })
        );
      }
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
    }
    if (name === 'GetResourceCommand' && model !== undefined) {
      return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(model) } });
    }
    return Promise.resolve({});
  });
}

describe('ordinary delete names what the service left in AWS (#8232)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    built.length = 0;
    builtCredentials.length = 0;
    ccRegion.value = 'us-east-1';
    mockLogsSend.mockReset().mockResolvedValue(DETAILS);
    mockLambdaSend.mockReset().mockResolvedValue({});
    mockEc2Send.mockReset().mockResolvedValue({});
    mockEfsSend.mockReset().mockResolvedValue({});
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: () => Promise<void> }).sleep = () => Promise.resolve();
  });

  it('reads the integration before the delete and, after it, names each survivor with its command', async () => {
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, { IntegrationName: 'my-int' });

    expect(calls.indexOf('GetIntegrationCommand')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('GetIntegrationCommand')).toBeLessThan(calls.indexOf('DeleteResourceCommand'));
    expect(built).toContain('logs@us-east-1');
    const warned = warnings().filter((w) => w.includes('leaves in AWS'));
    expect(warned).toHaveLength(1);
    const text = warned[0]!;
    for (const expected of [
      'aws opensearch delete-direct-query-data-source --data-source-name cloudwatch_logs_mxlw5gtrz4 --region us-east-1',
      'aws opensearchserverless delete-collection --id i5qq39p3fme1khthqjed --region us-east-1',
      'aws opensearchserverless delete-security-policy --type encryption --name cloudwatch-logs-e-mxlw5gtrz4 --region us-east-1',
      'aws opensearchserverless delete-security-policy --type network --name cloudwatch-logs-n-mxlw5gtrz4 --region us-east-1',
      'aws opensearchserverless delete-access-policy --type data --name cloudwatch-logs-mxlw5gtrz4 --region us-east-1',
      'aws opensearchserverless delete-lifecycle-policy --type retention --name cloudwatch-logs-mxlw5gtrz4 --region us-east-1',
      'OpenSearch Compute Unit (OCU) hours',
      'OpenSearch application evbgchmviparv5ilj9ba, which may be shared',
    ]) {
      expect(text).toContain(expected);
    }
    // The application is shared: named, never with a delete command.
    expect(text).not.toContain('delete-application');
  });

  it('prints no delete for the shared application when the record carries no properties', async () => {
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, undefined);
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain('evbgchmviparv5ilj9ba');
    expect(text).not.toContain('delete-application');
  });

  it('names no application the template declared (the user owns it), in CloudFormation\'s spelling', async () => {
    // The registry schema's spelling is what a synthesized template carries
    // (aws-cdk-lib maps `applicationArn` to it).
    const member = Object.keys(
      JSON.parse(PROPERTY_SCALAR_TYPES.get(INTEGRATION)!).ResourceConfig.OpenSearchResourceConfig
    );
    const spelling = member.find((m) => m.toLowerCase() === 'applicationarn')!;
    expect(spelling).toBe('ApplicationARN');
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, {
      ResourceConfig: { OpenSearchResourceConfig: { [spelling]: 'arn:x' } },
    });
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).not.toContain('evbgchmviparv5ilj9ba');
    expect(text).toContain('delete-collection');
  });

  it('warns nothing about survivors when the delete fails', async () => {
    ccSucceeds(undefined, true);
    await expect(provider.delete('Int', 'my-int', INTEGRATION, {})).rejects.toThrow();
    expect(warnings().filter((w) => w.includes('leaves in AWS'))).toEqual([]);
  });

  it('a failed read does not block the delete and says how to find the survivors', async () => {
    ccSucceeds();
    mockLogsSend.mockRejectedValue(
      Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' })
    );
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    expect(calls).toContain('DeleteResourceCommand');
    const text = warnings().join('\n');
    expect(text).toContain('cannot name what the delete leaves');
    expect(text).toContain('can keep billing');
    expect(text).toContain('CloudWatchOpenSearchIntegration=Dashboards');
    expect(text).toContain('aws opensearchserverless list-collections --region us-east-1');
  });

  it('an integration already gone reads nothing to report', async () => {
    ccSucceeds();
    mockLogsSend.mockRejectedValue(
      Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' })
    );
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    expect(warnings()).toEqual([]);
  });

  it('an unlisted type makes no extra call and builds no client', async () => {
    ccSucceeds();
    await provider.delete('Q', 'https://sqs/q', 'AWS::SQS::Queue', {});
    expect(built).toEqual([]);
    expect(calls).not.toContain('GetResourceCommand');
  });

  it('a canary names each layer version left after the delete, read after it', async () => {
    const id = '5506ca76-8375-498d-8f0f-9600d2a5a45d';
    const layer = `cwsyn-my-canary-${id}`;
    ccSucceeds({
      Name: 'my-canary',
      Id: id,
      Code: { SourceLocationArn: `arn:aws:lambda:us-east-1:123456789012:layer:${layer}:2` },
    });
    mockLambdaSend.mockImplementation(() => {
      // Read after the delete: what is left, not what was there.
      expect(calls).toContain('DeleteResourceCommand');
      return Promise.resolve({ LayerVersions: [{ Version: 1 }] });
    });
    await provider.delete('Canary', 'my-canary', 'AWS::Synthetics::Canary', {});
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain(
      `aws lambda delete-layer-version --layer-name ${layer} --version-number 1 --region us-east-1`
    );
    expect(text).not.toContain('--version-number 2');
  });

  it('a canary whose runtime publishes no layer reads nothing more', async () => {
    ccSucceeds({ Name: 'my-canary', Id: '5506ca76-8375-498d-8f0f-9600d2a5a45d', Code: {} });
    await provider.delete('Canary', 'my-canary', 'AWS::Synthetics::Canary', {});
    expect(mockLambdaSend).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it('the failed-CREATE remnant delete of a type the remnant sweep covers reports nothing', async () => {
    ccSucceeds({ Name: 'my-canary', Id: '5506ca76-8375-498d-8f0f-9600d2a5a45d' });
    await provider.delete('Canary', 'my-canary', 'AWS::Synthetics::Canary', undefined, {
      remnantOfFailedCreate: true,
    });
    expect(calls).not.toContain('GetResourceCommand');
    expect(warnings()).toEqual([]);
  });

  it('the remnant delete of a type with no remnant sweep still reports its survivors', async () => {
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, undefined, { remnantOfFailedCreate: true });
    expect(warnings().some((w) => w.includes('delete-collection'))).toBe(true);
  });

  it('a SageMaker domain names its home EFS (mount targets first) and both NFS groups (peer rules first)', async () => {
    ccSucceeds({ DomainId: 'd-abc123', HomeEfsFileSystemId: 'fs-0123', VpcId: 'vpc-1' });
    mockEfsSend.mockResolvedValue({ MountTargets: [{ MountTargetId: 'fsmt-1' }] });
    mockEc2Send.mockImplementation((cmd: { constructor: { name: string }; input: unknown }) => {
      if (cmd.constructor.name === 'DescribeSecurityGroupsCommand') {
        return Promise.resolve({
          SecurityGroups: [
            { GroupId: 'sg-in', GroupName: 'security-group-for-inbound-nfs-d-abc123' },
            { GroupId: 'sg-out', GroupName: 'security-group-for-outbound-nfs-d-abc123' },
          ],
        });
      }
      return Promise.resolve({
        SecurityGroupRules: [
          { SecurityGroupRuleId: 'sgr-1', GroupId: 'sg-in', IsEgress: false, ReferencedGroupInfo: { GroupId: 'sg-out' } },
          { SecurityGroupRuleId: 'sgr-2', GroupId: 'sg-out', IsEgress: true, ReferencedGroupInfo: { GroupId: 'sg-in' } },
          { SecurityGroupRuleId: 'sgr-3', GroupId: 'sg-out', IsEgress: true },
        ],
      });
    });
    await provider.delete('Domain', 'd-abc123', 'AWS::SageMaker::Domain', {});
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    const mt = text.indexOf('aws efs delete-mount-target --mount-target-id fsmt-1 --region us-east-1');
    const fs = text.indexOf('aws efs delete-file-system --file-system-id fs-0123 --region us-east-1');
    expect(mt).toBeGreaterThan(0);
    expect(fs).toBeGreaterThan(mt);
    expect(text).toContain(
      'aws ec2 revoke-security-group-ingress --group-id sg-in --security-group-rule-ids sgr-1 --region us-east-1'
    );
    expect(text).toContain(
      'aws ec2 revoke-security-group-egress --group-id sg-out --security-group-rule-ids sgr-2 --region us-east-1'
    );
    expect(text).not.toContain('sgr-3');
    expect(text).toContain('aws ec2 delete-security-group --group-id sg-in --region us-east-1');
    expect(text).toContain('aws ec2 delete-security-group --group-id sg-out --region us-east-1');
    // Every cross-reference of both groups is revoked before either is deleted.
    const lastRevoke = Math.max(text.lastIndexOf('revoke-security-group-ingress'), text.lastIndexOf('revoke-security-group-egress'));
    expect(lastRevoke).toBeLessThan(text.indexOf('delete-security-group'));
  });

  it('a delete retried after AWS already deleted the resource still names the first read\'s survivors (one read)', async () => {
    let attempt = 0;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      calls.push(name);
      if (name === 'DeleteResourceCommand') {
        attempt++;
        if (attempt === 1) {
          return Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
        }
        return Promise.reject(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
      }
      return Promise.resolve({});
    });
    await expect(provider.delete('Int', 'my-int', INTEGRATION, {})).rejects.toThrow();
    // AWS deleted it: a second read would find nothing.
    mockLogsSend.mockRejectedValue(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    expect(mockLogsSend).toHaveBeenCalledTimes(1);
    const warned = warnings().filter((w) => w.includes('leaves in AWS'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('delete-collection --id i5qq39p3fme1khthqjed');
  });

  it('a delete refused by the region pre-flight reads nothing', async () => {
    ccSucceeds();
    await expect(
      provider.delete('Int', 'my-int', INTEGRATION, {}, { expectedRegion: 'eu-west-1' })
    ).rejects.toThrow();
    expect(mockLogsSend).not.toHaveBeenCalled();
    expect(calls).not.toContain('DeleteResourceCommand');
  });

  it('a hanging read is bounded and reported as unidentified', async () => {
    const capture = await captureDeleteCompanions(
      INTEGRATION,
      'my-int',
      'Int',
      {},
      () => new Promise(() => undefined),
      { debug: vi.fn(), warn: vi.fn() },
      'us-east-1',
      20
    );
    expect(capture).toMatchObject({ kind: 'unidentified', region: 'us-east-1' });
  });

  it('a SageMaker group read that fails keeps the EFS it identified and says what it could not', async () => {
    ccSucceeds({ DomainId: 'd-abc123', HomeEfsFileSystemId: 'fs-0123', VpcId: 'vpc-1' });
    mockEfsSend.mockResolvedValue({ MountTargets: [] });
    mockEc2Send.mockRejectedValue(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));
    await provider.delete('Domain', 'd-abc123', 'AWS::SageMaker::Domain', {});
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain('aws efs delete-file-system --file-system-id fs-0123 --region us-east-1');
    expect(text).toContain('not identified: the NFS security groups security-group-for-inbound-nfs-d-abc123');
  });

  it('a canary whose after-delete listing fails says how to find the layer versions', async () => {
    const id = '5506ca76-8375-498d-8f0f-9600d2a5a45d';
    ccSucceeds({
      Name: 'my-canary',
      Id: id,
      Code: { SourceLocationArn: `arn:aws:lambda:us-east-1:123456789012:layer:cwsyn-my-canary-${id}:2` },
    });
    mockLambdaSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await provider.delete('Canary', 'my-canary', 'AWS::Synthetics::Canary', {});
    const text = warnings().join('\n');
    expect(text).toContain('could not list what Synthetics left');
    expect(text).toContain('aws lambda list-layers --region us-east-1');
  });

  it('the failed-CREATE remnant delete of a canary reads and reports nothing of its own (the remnant sweep owns it)', async () => {
    const id = '5506ca76-8375-498d-8f0f-9600d2a5a45d';
    mockCloudControlSend.mockImplementation(
      (cmd: { constructor: { name: string }; input: { RequestToken?: string } }) => {
        const name = cmd.constructor.name;
        calls.push(name);
        if (name === 'CreateResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
        }
        if (name === 'DeleteResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-delete' } });
        }
        if (name === 'GetResourceRequestStatusCommand') {
          return Promise.resolve({
            ProgressEvent:
              cmd.input.RequestToken === 'tok-create'
                ? {
                    OperationStatus: 'FAILED',
                    StatusMessage: 'The role defined for the function cannot be assumed by Lambda.',
                    ErrorCode: 'GeneralServiceException',
                    TypeName: 'AWS::Synthetics::Canary',
                    Identifier: 'my-canary',
                  }
                : { OperationStatus: 'SUCCESS', Operation: 'DELETE' },
          });
        }
        if (name === 'GetResourceCommand') {
          return Promise.resolve({
            ResourceDescription: {
              Properties: JSON.stringify({
                Name: 'my-canary',
                Id: id,
                Code: {
                  SourceLocationArn: `arn:aws:lambda:us-east-1:123456789012:layer:cwsyn-my-canary-${id}:1`,
                },
              }),
            },
          });
        }
        return Promise.resolve({});
      }
    );
    mockLambdaSend.mockImplementation((cmd: { constructor: { name: string } }) =>
      Promise.resolve(
        cmd.constructor.name === 'ListLayerVersionsCommand' ? { LayerVersions: [{ Version: 1 }] } : {}
      )
    );
    await expect(
      provider.create('Canary', 'AWS::Synthetics::Canary', { Name: 'my-canary' })
    ).rejects.toBeInstanceOf(Error);
    expect(calls).toContain('DeleteResourceCommand');
    // One model read: the remnant sweep's. A second would be this capture.
    expect(calls.filter((c) => c === 'GetResourceCommand')).toHaveLength(1);
    expect(warnings().filter((w) => w.includes('leaves in AWS'))).toEqual([]);
  });

  it('reads with the Cloud Control client\'s own credentials and region, not the ambient ones', async () => {
    ccRegion.value = 'eu-west-2';
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    expect(built).toEqual(['logs@eu-west-2']);
    expect(builtCredentials).toEqual([ccCredentials]);
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain('delete-collection --id i5qq39p3fme1khthqjed --region eu-west-2');
    expect(text).not.toContain('us-east-1');
  });

  it('a later, separate delete of the same id reads again (the cache ends with the delete)', async () => {
    ccSucceeds();
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    expect(mockLogsSend).toHaveBeenCalledTimes(2);
  });

  it('a failed attempt\'s read is not reused past the retry window', async () => {
    let attempt = 0;
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      calls.push(name);
      if (name === 'DeleteResourceCommand') {
        attempt++;
        if (attempt === 1) {
          return Promise.reject(Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }));
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Operation: 'DELETE' } });
      }
      return Promise.resolve({});
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    await expect(provider.delete('Int', 'my-int', INTEGRATION, {})).rejects.toThrow();
    clock.mockReturnValue(now + COMPANION_RETRY_REUSE_MS + 1);
    await provider.delete('Int', 'my-int', INTEGRATION, {});
    clock.mockRestore();
    expect(mockLogsSend).toHaveBeenCalledTimes(2);
  });

  it('a SageMaker rule read that fails keeps the groups it identified and marks the rules unverified', async () => {
    ccSucceeds({ DomainId: 'd-abc123', HomeEfsFileSystemId: 'fs-0123', VpcId: 'vpc-1' });
    mockEfsSend.mockResolvedValue({ MountTargets: [] });
    mockEc2Send.mockImplementation((cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeSecurityGroupsCommand'
        ? Promise.resolve({
            SecurityGroups: [
              { GroupId: 'sg-in', GroupName: 'security-group-for-inbound-nfs-d-abc123' },
              { GroupId: 'sg-out', GroupName: 'security-group-for-outbound-nfs-d-abc123' },
            ],
          })
        : Promise.reject(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }))
    );
    await provider.delete('Domain', 'd-abc123', 'AWS::SageMaker::Domain', {});
    const text = warnings().find((w) => w.includes('leaves in AWS'))!;
    expect(text).toContain('aws ec2 delete-security-group --group-id sg-in --region us-east-1');
    expect(text).toContain('aws ec2 delete-security-group --group-id sg-out --region us-east-1');
    expect(text).toContain('not identified: the rules of sg-in and sg-out');
  });

  it('a SageMaker read that misses the deadline keeps the EFS it named and aborts the pending read', async () => {
    let seen: AbortSignal | undefined;
    const hang = (_cmd: unknown, options?: { abortSignal?: AbortSignal }) => {
      seen = options?.abortSignal;
      return new Promise(() => undefined);
    };
    const capture = await captureDeleteCompanions(
      'AWS::SageMaker::Domain',
      'd-abc123',
      'Domain',
      {},
      async () => ({
        region: 'eu-west-2',
        clients: {
          cloudControl: {
            send: async () => ({
              ResourceDescription: {
                Properties: JSON.stringify({ DomainId: 'd-abc123', HomeEfsFileSystemId: 'fs-0123' }),
              },
            }),
          },
          logs: () => ({ send: hang }),
          lambda: () => ({ send: hang }),
          ec2: () => ({ send: hang }),
          efs: () => ({ send: hang }),
          rds: () => ({ send: hang }),
          ecrIn: () => ({ send: hang }),
          redshiftIn: () => ({ send: hang }),
          redshiftServerlessIn: () => ({ send: hang }),
        },
      }),
      { debug: vi.fn(), warn: vi.fn() },
      'eu-west-2',
      20
    );
    expect(capture?.kind).toBe('identified');
    if (capture?.kind !== 'identified') return;
    const survivors = await capture.captured.survivors();
    expect(survivors.map((s) => s.commands.map((c) => c.render()).join(' '))).toEqual([
      'aws efs delete-file-system --file-system-id fs-0123 --region eu-west-2',
    ]);
    expect(capture.captured.unidentified?.join(' ')).toContain('did not answer within');
    expect(seen?.aborted).toBe(true);
  });
});
