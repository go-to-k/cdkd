import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { KMSClient } from '@aws-sdk/client-kms';
import { RDSClient } from '@aws-sdk/client-rds';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { partitionDerivedSecretChanges } from '../../../src/cli/commands/drift/redaction.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import { withSystemParameterValues } from '../../../src/provisioning/cloud-control/rds-parameter-defaults.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withoutDriftLookups } from '../../../src/provisioning/drift-lookup-scope.js';
import { DocDBProvider } from '../../../src/provisioning/providers/docdb-provider.js';
import { withDeclaredMasterSecretKey } from '../../../src/provisioning/providers/rds/replication-kms-key.js';
import type { ResourceState } from '../../../src/types/state.js';

/** go-to-k/cdkd#8997: declared values a read leaves out or answers in a form that needs a lookup. */
type Bag = Record<string, unknown>;
afterEach(() => vi.restoreAllMocks());

describe.each([
  ['AWS::RDS::DBParameterGroup', 'DBParameterGroupName'],
  ['AWS::RDS::DBClusterParameterGroup', 'DBClusterParameterGroupName'],
])('%s parameters set to an engine default', (type, nameKey) => {
  const sent = { Parameters: { 'rds.force_ssl': '1', log_statement: 'ddl' } };
  const read = { [nameKey]: 'g', Parameters: { log_statement: 'ddl' } };
  const answer = (...pages: Bag[]) => {
    const send = vi.spyOn(RDSClient.prototype, 'send');
    for (const page of pages) send.mockImplementationOnce(async () => page as never);
    return send;
  };
  const io = () => ({ region: async () => 'us-east-1', warn: vi.fn() });
  const force = (ParameterValue: string) => ({ ParameterName: 'rds.force_ssl', ParameterValue });

  it('takes the live value from the page that holds it, then stops', async () => {
    const send = answer({ Parameters: [], Marker: 'm' }, { Parameters: [force('1')], Marker: 'n' });
    const aws = await withSystemParameterValues(io(), type, sent, read);
    expect(aws['Parameters']).toEqual(sent.Parameters);
    expect(send).toHaveBeenCalledTimes(2);
    expect(calculateResourceDrift(sent, aws, { resourceType: type })).toEqual([]);
  });

  it('reports a parameter reset outside cdkd with its live value', async () => {
    answer({ Parameters: [force('0')] });
    const aws = await withSystemParameterValues(io(), type, sent, read);
    expect(calculateResourceDrift(sent, aws, { resourceType: type })).toMatchObject([
      { stateValue: '1', awsValue: '0' },
    ]);
  });

  it('makes no call when the read holds every parameter, or where lookups are barred', async () => {
    const send = answer();
    expect(await withSystemParameterValues(io(), type, read, read)).toBe(read);
    expect(
      await withoutDriftLookups(() => withSystemParameterValues(io(), type, sent, read))
    ).toBe(read);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the read and says so when the lookup fails', async () => {
    vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async () => {
      throw new Error('denied');
    });
    const sink = io();
    expect(await withSystemParameterValues(sink, type, sent, read)).toBe(read);
    expect(sink.warn).toHaveBeenCalledOnce();
  });
});

describe('the KMS key of a managed master user secret', () => {
  const KEY = 'arn:aws:kms:us-east-1:000000000000:key/1111';
  const bag = (KmsKeyId: string) => ({ MasterUserSecret: { KmsKeyId } });
  const align = (declared: string, warn = vi.fn()) =>
    withDeclaredMasterSecretKey.call({ logger: { warn } } as never, bag(declared), bag(KEY));

  it('matches an alias, a bare id and nothing else', async () => {
    const send = vi
      .spyOn(KMSClient.prototype, 'send')
      .mockImplementation(async () => ({ KeyMetadata: { Arn: KEY } }) as never);
    expect(await align('alias/aws/secretsmanager')).toEqual(bag('alias/aws/secretsmanager'));
    expect(send).toHaveBeenCalledOnce();
    expect(await align('1111')).toEqual(bag('1111'));
    expect(await align('2222')).toEqual(bag(KEY));
    expect(await align(KEY.replace('us-east-1', 'us-west-2'))).toEqual(bag(KEY));
    expect(send).toHaveBeenCalledOnce();
  });

  it('reports an alias that names another key', async () => {
    vi.spyOn(KMSClient.prototype, 'send').mockImplementation(
      async () => ({ KeyMetadata: { Arn: `${KEY}2` } }) as never
    );
    expect(await align('alias/mine')).toEqual(bag(KEY));
  });

  it('makes no call where lookups are barred', async () => {
    const send = vi.spyOn(KMSClient.prototype, 'send');
    expect(await withoutDriftLookups(() => align('alias/mine'))).toEqual(bag(KEY));
    expect(send).not.toHaveBeenCalled();
  });
});

describe('members a read never returns', () => {
  it('a DocDB master password is not compared', () => {
    const paths = new DocDBProvider().getDriftUnknownPaths('AWS::DocDB::DBCluster', {
      MasterUserPassword: 'p',
    });
    expect(paths).toContain('MasterUserPassword');
  });

  it.each([
    ['AWS::GlobalAccelerator::CrossAccountAttachment', ['Tags']],
    ['AWS::IAM::VirtualMFADevice', ['Tags', 'Users']],
    ['AWS::SQS::Queue', []],
  ])('%s: %j', (type, expected) => {
    expect(new CloudControlProvider().getDriftUnknownPaths(type)).toEqual(expected);
  });
});

describe('a secret imported from another stack', () => {
  const record = (over: Partial<ResourceState> = {}): ResourceState => ({
    physicalId: 'p',
    resourceType: 'AWS::SSM::Parameter',
    properties: { Value: SECRET_MASK, Description: 'd' },
    maskedPropertyFingerprints: { Value: 'sha256:00' },
    ...over,
  });
  const change = { path: 'Value', stateValue: SECRET_MASK, awsValue: 'plain' };
  const split = (resource: ResourceState, ...changes: (typeof change)[]) =>
    partitionDerivedSecretChanges(changes, resource, resource.properties);

  it('is not compared while the state holds only its mask', () => {
    expect(split(record(), change)).toEqual({ kept: [], derivedSecretPaths: ['Value'] });
  });

  it('keeps every other change, and a mask nothing recorded', () => {
    const other = { path: 'Description', stateValue: 'd', awsValue: 'e' };
    expect(split(record(), other).kept).toEqual([other]);
    const unmarked = record({ maskedPropertyFingerprints: undefined });
    expect(split(unmarked, change).kept).toEqual([change]);
  });

  it('leaves a record with a snapshot to the marks of that snapshot', () => {
    const held = record({ observedProperties: { Value: SECRET_MASK } });
    expect(split(held, change).kept).toEqual([change]);
  });

  it('reports the value deleted outside cdkd', () => {
    const gone = { ...change, awsValue: undefined as unknown as string };
    expect(split(record(), gone).kept).toEqual([gone]);
  });
});
