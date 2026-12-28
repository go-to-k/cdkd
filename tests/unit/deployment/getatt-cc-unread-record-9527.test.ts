/**
 * go-to-k/cdkd#9527: a Cloud Control record written without its attributes (the read after its
 * create or update failed) never makes `Fn::GetAtt` answer the physical id for another value.
 *
 * Measured with CloudFormation (us-east-1, 2026-12-27): `[Registry, RegistryName]` is the name;
 * `RegistryArn` and `Ref` are the ARN.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { AttributeHealer } from '../../../src/deployment/deploy-engine/attribute-healer.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import type { ResourceState } from '../../../src/types/state.js';

const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: warnSpy, error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) } }),
}));

const REGISTRY = 'AWS::EventSchemas::Registry';
const ARN = 'arn:aws:schemas:us-east-1:123456789012:registry/my-registry';
const PID = 'the-physical-id';

/** cdkd derives these from the physical id it was given, so they answer without a read. */
const DERIVED_FROM_PHYSICAL_ID = [
  'AWS::AppSync::GraphQLApi.ApiId',
  'AWS::Connect::Instance.Id',
  'AWS::EC2::SecurityGroup.GroupId',
  'AWS::ECS::Service.Name',
  'AWS::ECS::Service.ServiceArn',
  'AWS::Events::Rule.RuleName',
  'AWS::SNS::Topic.TopicName',
  'AWS::SQS::Queue.QueueName',
];

const record = (over: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: ARN,
    resourceType: REGISTRY,
    properties: { RegistryName: 'my-registry' },
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    ...over,
  }) as unknown as ResourceState;

const healerOver = (
  provider: object,
  baseline: Record<string, ResourceState> = {},
  secrets?: RecordedSecretValues
) =>
  new AttributeHealer({
    providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) } as never,
    baseline,
    stackRegion: 'us-east-1',
    logger: { debug: () => undefined },
    resolvedSecretsOf: () => secrets,
    namingSecrets: () => ({}) as never,
  });

const getAtt = (attribute: string, resource: ResourceState, healer?: AttributeHealer) =>
  new IntrinsicFunctionResolver('us-east-1').resolve({ 'Fn::GetAtt': ['X', attribute] }, {
    template: { Resources: { X: { Type: resource.resourceType, Properties: {} } } },
    resources: { X: resource },
    ...(healer && {
      attributeHealer: (id: string, r: ResourceState) => healer.heal(id, r, 'App'),
    }),
  } as ResolverContext);

const failing = () => ({
  import: vi.fn(async () =>
    Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }))
  ),
});

describe('Fn::GetAtt over a Cloud Control record with no attributes (#9527)', () => {
  beforeEach(() => {
    resetAccountInfoCache();
    warnSpy.mockReset();
  });

  it('reads the attribute the deploy recorded nothing for, not the physical id', async () => {
    const provider = {
      import: vi.fn(async () => ({ physicalId: ARN, attributes: { RegistryName: 'my-registry' } })),
    };
    await expect(getAtt('RegistryName', record(), healerOver(provider))).resolves.toBe('my-registry');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('refuses, and does not serve or name the declared value, when the read fails or withholds it', async () => {
    const withheld = {
      import: vi.fn(async () => ({ physicalId: ARN, attributes: { RegistryName: '***' } })),
    };
    const notReportedYet = { import: vi.fn(async () => null) };
    for (const provider of [failing(), withheld, notReportedYet]) {
      const refusal = getAtt('RegistryName', record(), healerOver(provider));
      await expect(refusal).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
      await expect(refusal).rejects.not.toThrow(/my-registry(?!")/);
    }
  });

  it('says to deploy again when AWS does not report a resource yet', async () => {
    const provider = { import: vi.fn(async () => null) };
    await expect(getAtt('RegistryName', record(), healerOver(provider))).rejects.toThrow(/deploy again/);
  });

  it('takes an empty Cloud Control answer as a failed read', async () => {
    const empty = Object.setPrototypeOf(
      { import: vi.fn(async () => ({ physicalId: ARN, attributes: {} })) },
      CloudControlProvider.prototype
    ) as object;
    await expect(getAtt('RegistryName', record(), healerOver(empty))).rejects.toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });

  it('answers a GraphQL API id from the ARN Cloud Control records', async () => {
    const arn = 'arn:aws:appsync:us-east-1:123456789012:apis/abc123';
    const api = record({ resourceType: 'AWS::AppSync::GraphQLApi', physicalId: arn });
    await expect(getAtt('ApiId', api, healerOver(failing()))).resolves.toBe('abc123');
    await expect(getAtt('Arn', api, healerOver(failing()))).resolves.toBe(arn);
  });

  it('refuses a joined identifier for an attribute that is one part of it', async () => {
    const resource = record({
      resourceType: 'AWS::SSO::PermissionSet',
      physicalId: 'arn:aws:sso:::instance/ssoins-1|arn:aws:sso:::permissionSet/ssoins-1/ps-1',
      properties: {},
    });
    await expect(
      getAtt('PermissionSetArn', resource, healerOver(failing()))
    ).rejects.toBeInstanceOf(IntrinsicResolutionRefusalError);
    // The registry's ARN is its whole identifier.
    await expect(getAtt('RegistryArn', record(), healerOver(failing()))).resolves.toBe(ARN);
  });

  it('reads again for an attribute of a record this deploy wrote, once, and keeps the answer', async () => {
    const type = 'AWS::EventSchemas::Schema';
    const written = record({ resourceType: type, physicalId: PID, properties: {} });
    const provider = {
      import: vi.fn(async () => ({ physicalId: PID, attributes: { SchemaVersion: '3' } })),
    };
    const healer = healerOver(provider);
    await expect(getAtt('SchemaVersion', written, healer)).resolves.toBe('3');
    await expect(getAtt('SchemaVersion', written, healer)).resolves.toBe('3');
    expect(provider.import).toHaveBeenCalledTimes(1);
    expect(healer.withHealedAttributes('X', written).attributes).toEqual({ SchemaVersion: '3' });
  });

  it('does not answer a rewritten record from the read of the record before it', async () => {
    const type = 'AWS::EventSchemas::Schema';
    const loaded = record({ resourceType: type, physicalId: PID, properties: {} });
    let version = 1;
    const provider = {
      import: vi.fn(async () => ({ physicalId: PID, attributes: { SchemaVersion: String(version++) } })),
    };
    const healer = healerOver(provider, { X: loaded });
    await expect(getAtt('SchemaVersion', loaded, healer)).resolves.toBe('1');
    const rewritten = { ...loaded, attributes: {} };
    expect(healer.withHealedAttributes('X', rewritten).attributes).toEqual({});
    await expect(getAtt('SchemaVersion', rewritten, healer)).resolves.toBe('2');
    expect(healer.withHealedAttributes('X', rewritten).attributes).toEqual({ SchemaVersion: '2' });
    // The earlier record is never answered from the later one's read.
    await expect(getAtt('SchemaVersion', loaded, healer)).resolves.toBe('3');
  });

  it('never records an attribute that echoes a property recorded as a secret reference', async () => {
    const loaded = record({
      resourceType: 'AWS::EventSchemas::Schema',
      physicalId: PID,
      properties: { Description: '{{resolve:secretsmanager:s:SecretString:pw}}', Type: 'OpenApi3' },
    });
    const provider = {
      import: vi.fn(async () => ({
        physicalId: PID,
        attributes: { Description: 'plaintext', SchemaVersion: '1', Type: 'OpenApi3' },
      })),
    };
    const healer = healerOver(provider, { X: loaded });
    await getAtt('SchemaVersion', loaded, healer);
    expect(healer.withHealedAttributes('X', loaded).attributes).toEqual({
      SchemaVersion: '1',
      Type: 'OpenApi3',
    });

    // With the resource's secrets at hand the save redacts the value, so nothing is left out.
    const resolved = healerOver(provider, { X: loaded }, new Map());
    await getAtt('SchemaVersion', loaded, resolved);
    expect(resolved.withHealedAttributes('X', loaded).attributes).toHaveProperty('Description');
  });

  it('does not advise dropping --strict-getatt for an attribute the schema lacks', async () => {
    const sdkRecord = record({ provisionedBy: 'sdk' });
    const strict = (attribute: string) =>
      new IntrinsicFunctionResolver('us-east-1', { strictGetAtt: true }).resolve(
        { 'Fn::GetAtt': ['X', attribute] },
        {
          template: { Resources: { X: { Type: REGISTRY, Properties: {} } } },
          resources: { X: sdkRecord },
        } as ResolverContext
      );
    await expect(strict('NoSuchAttribute')).rejects.toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('Drop --strict-getatt') })
    );
  });

  it('leaves a record an SDK provider wrote in this deploy alone', async () => {
    const provider = failing();
    await expect(
      healerOver(provider).heal('X', record({ provisionedBy: 'sdk' }), 'App')
    ).resolves.toEqual({ kind: 'not-attempted' });
    expect(provider.import).not.toHaveBeenCalled();
  });

  /** The identifier Cloud Control records: its fields joined by `|`, an `...Arn` field as an ARN. */
  const ccPhysicalId = (type: string, fields: readonly string[]): string =>
    fields
      .map((path) => {
        const field = path.split('/').pop()!;
        return field.endsWith('Arn') || field === 'ARN'
          ? `arn:aws:svc:us-east-1:123456789012:instance/my-${field}`
          : type === 'AWS::SQS::Queue'
            ? 'https://sqs.us-east-1.amazonaws.com/123456789012/my-queue'
            : `my-${field}`;
      })
      .join('|');

  it('no value built from a Cloud Control identifier holds an ARN inside another value', async () => {
    const healer = healerOver(failing());
    const wrong: string[] = [];
    let served = 0;
    for (const [type, properties] of TOP_LEVEL_PROPERTIES) {
      const fields = PRIMARY_IDENTIFIER_SNAPSHOT.get(type);
      if (fields === undefined || type.startsWith('AWS::CloudFormation::')) continue;
      const physicalId = ccPhysicalId(type, fields);
      for (const property of properties) {
        const resource = record({ resourceType: type, physicalId, properties: {} });
        const value = await getAtt(property, resource, healer).catch(() => undefined);
        if (typeof value !== 'string') continue;
        served++;
        const nested = value.lastIndexOf('arn:') > 0 || value.includes('|');
        const arnForName = value.startsWith('arn:') && !/arn$/i.test(property);
        if ((nested || arnForName) && !fields.includes(`/properties/${property}`)) {
          wrong.push(`${type}.${property} = ${value}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(served).toBeGreaterThan(1000);
  });

  it('no property of any registry type resolves to the physical id once the read fails, except its identifier', async () => {
    const leaks: string[] = [];
    let refused = 0;
    for (const [type, properties] of TOP_LEVEL_PROPERTIES) {
      // cdkd handles both itself, never through Cloud Control.
      if (type === 'AWS::CloudFormation::CustomResource' || type === 'AWS::CloudFormation::Stack') continue;
      const identifier = PRIMARY_IDENTIFIER_SNAPSHOT.get(type) ?? [];
      const healer = healerOver(failing());
      for (const property of properties) {
        const resource = record({ resourceType: type, physicalId: PID, properties: {} });
        try {
          const value = await getAtt(property, resource, healer);
          const isIdentifier = identifier.length === 1 && identifier[0] === `/properties/${property}`;
          if (!isIdentifier && value === PID) leaks.push(`${type}.${property}`);
        } catch (error) {
          expect(error, `${type}.${property}`).toBeInstanceOf(IntrinsicResolutionRefusalError);
          refused++;
        }
      }
    }
    expect(leaks.sort()).toEqual(DERIVED_FROM_PHYSICAL_ID);
    expect(refused).toBeGreaterThan(5000);
  });
});
