/**
 * go-to-k/cdkd#9853: `cdkd export` builds the import identifier of any resource Cloud Control
 * manages from its physical id. The population is every type the registry identifies by several
 * members and `COMPOSITE_ID_SPLITTERS` does not name, driven through `buildImportPlan`.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { buildImportPlan } from '../../../src/cli/commands/export/import-plan.js';
import {
  COMPOSITE_ID_SPLITTERS,
  splitCloudControlIdentifier,
} from '../../../src/cli/commands/export/composite-id-splitters.js';
import {
  MEASURED_WITHOUT_READ_HANDLER,
  physicalIdIsNotImportIdentifier,
} from '../../../src/cli/commands/export/type-schema.js';
import { IMPORT_UNSUPPORTED_RECREATABLE_TYPES } from '../../../src/cli/commands/export/plan-types.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

const REGISTRY = (
  JSON.parse(
    readFileSync(new URL('../../fixtures/cfn-primary-identifiers.json', import.meta.url), 'utf8')
  ) as { primaryIdentifiers: Record<string, string[]> }
).primaryIdentifiers;

const COMPOSITES = Object.entries(REGISTRY)
  .filter(([, fields]) => fields.length > 1)
  // CloudFormation's name for a nested member (measured with GetTemplateSummary).
  .map(([type, fields]): [string, string[]] => [type, fields.map((f) => f.replaceAll('/', '.'))]);

const POPULATION = COMPOSITES.filter(
  ([type]) =>
    !Object.hasOwn(COMPOSITE_ID_SPLITTERS, type) &&
    !IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(type) &&
    !MEASURED_WITHOUT_READ_HANDLER.has(type) &&
    physicalIdIsNotImportIdentifier(type) === undefined
);

async function plan(
  resourceType: string,
  fields: readonly string[],
  physicalId: string,
  properties: Record<string, unknown>,
  provisionedBy: 'sdk' | 'cc-api' | 'not recorded' = 'cc-api',
  recordedType = resourceType
) {
  const cfn = {
    send: async () => ({
      Schema: JSON.stringify({
        primaryIdentifier: fields.map((f) => `/properties/${f.replaceAll('.', '/')}`),
        handlers: { read: {} },
      }),
    }),
  } as unknown as AwsClients['cloudFormation'];
  const state = {
    version: 19,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: {
      Thing: {
        physicalId,
        resourceType: recordedType,
        properties,
        attributes: {},
        dependencies: [],
        ...(provisionedBy !== 'not recorded' && { provisionedBy }),
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = { Resources: { Thing: { Type: resourceType, Properties: { ...properties } } } };
  const { phase1Imports, blocked } = await buildImportPlan(state, template, cfn, 'MyStack');
  return { identifier: phase1Imports[0]?.resourceIdentifier, reason: blocked[0]?.reason };
}

/** `{'Schedule.ScheduleId': 'x'}` as the recorded `{Schedule: {ScheduleId: 'x'}}`. */
const recordedAt = (field: string, value: unknown): Record<string, unknown> =>
  field
    .split('.')
    .reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;

const valuesOf = (fields: readonly string[]): Record<string, string> =>
  Object.fromEntries(fields.map((field, i) => [field, `value-${i}`]));

describe('export identifiers of Cloud Control-managed resources (#9853)', () => {
  it('covers the types that had no entry', () => {
    expect(POPULATION.length).toBeGreaterThanOrEqual(280);
    expect(POPULATION.map(([type]) => type)).toContain('AWS::Cognito::UserPoolIdentityProvider');
  });

  it('builds every type identifier from the joined physical id, in the registry order', async () => {
    const wrong: string[] = [];
    for (const [type, fields] of POPULATION) {
      const values = valuesOf(fields);
      const id = Object.values(values).join('|');
      // With nothing recorded, and with the last member recorded.
      for (const properties of [{}, recordedAt(fields.at(-1)!, `value-${fields.length - 1}`)]) {
        const { identifier, reason } = await plan(type, fields, id, properties);
        if (JSON.stringify(identifier) !== JSON.stringify(values)) wrong.push(`${type}: ${reason}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('refuses every type whose physical id disagrees with a recorded member', async () => {
    const accepted: string[] = [];
    for (const [type, fields] of POPULATION) {
      const id = Object.values(valuesOf(fields)).join('|');
      const { identifier, reason } = await plan(
        type,
        fields,
        id,
        recordedAt(fields.at(-1)!, 'another-value')
      );
      if (identifier !== undefined || !reason?.includes('does not carry the recorded')) {
        accepted.push(type);
      }
    }
    expect(accepted).toEqual([]);
  });

  const FIELDS = ['LogGroupName', 'FilterName'];

  it.each(['only-one', 'a|b|c', 'a|', '|b', ''])('refuses the physical id "%s"', async (id) => {
    const { identifier, reason } = await plan('AWS::Logs::MetricFilter', FIELDS, id, {});
    expect(identifier).toBeUndefined();
    expect(reason).toBeDefined();
  });

  it('takes a member that itself holds a | from the recorded properties', async () => {
    const properties = { LogGroupName: 'group', FilterName: 'a|b' };
    const { identifier } = await plan('AWS::Logs::MetricFilter', FIELDS, 'group|a|b', properties);
    expect(identifier).toEqual(properties);
  });

  it('compares a numeric member and leaves it out of the overlay', async () => {
    const type = 'AWS::EC2::TransitGatewayMeteringPolicyEntry';
    const fields = ['TransitGatewayMeteringPolicyId', 'PolicyRuleNumber'];
    const same = splitCloudControlIdentifier(type, fields, 'p|10', { PolicyRuleNumber: 10 });
    expect(same.resourceIdentifier).toEqual({
      TransitGatewayMeteringPolicyId: 'p',
      PolicyRuleNumber: '10',
    });
    expect(same.propertiesOverlay).toEqual({ TransitGatewayMeteringPolicyId: 'p' });
    expect(() => splitCloudControlIdentifier(type, fields, 'p|20', { PolicyRuleNumber: 10 })).toThrow(
      'does not carry the recorded PolicyRuleNumber'
    );
  });

  it('refuses a record of another type without printing its physical id', async () => {
    const { identifier, reason } = await plan(
      'AWS::ECS::Service',
      ['ServiceArn', 'Cluster'],
      'da2-notarealkey',
      {},
      'sdk',
      'AWS::AppSync::ApiKey'
    );
    expect(identifier).toBeUndefined();
    expect(reason).toContain('AWS::AppSync::ApiKey');
    expect(reason).not.toContain('da2-notarealkey');
  });

  it.each(['sdk', 'not recorded'] as const)(
    'does not guess for a record Cloud Control does not manage (%s)',
    async (provisionedBy) => {
      const { identifier, reason } = await plan(
        'AWS::Fake::Composite',
        ['First', 'Second'],
        'a|b',
        {},
        provisionedBy
      );
      expect(identifier).toBeUndefined();
      expect(reason).toMatch(/composite primary identifier \(2 fields: First, Second\)/);
    }
  );
});

/** Joined ids Cloud Control stores for a type with an entry, where the entry wants more than `value-N`. */
const JOINED: Record<string, [string, Record<string, unknown>]> = {
  'AWS::EC2::EIP': ['203.0.113.7|eipalloc-0abc', {}],
  'AWS::EC2::Route': ['rtb-1|10.0.0.0/16', { DestinationCidrBlock: '10.0.0.0/16' }],
  'AWS::EC2::VPCCidrBlock': ['vpc-cidr-assoc-1|vpc-1', { VpcId: 'vpc-1' }],
  'AWS::EC2::VPCGatewayAttachment': ['IGW|vpc-1', { InternetGatewayId: 'igw-1' }],
  'AWS::Cognito::UserPoolClient': ['us-east-1_abc|client1', { UserPoolId: 'us-east-1_abc' }],
  'AWS::Cognito::UserPoolDomain': ['us-east-1_abc|domain1', { UserPoolId: 'us-east-1_abc' }],
  'AWS::ECS::Service': ['arn:aws:ecs:us-east-1:123456789012:service/prod/web|prod', {}],
  'AWS::EMR::InstanceFleetConfig': ['j-1ABC|if-1ABC', { ClusterId: 'j-1ABC' }],
  'AWS::EMR::InstanceGroupConfig': ['ig-1ABC|j-1ABC', { JobFlowId: 'j-1ABC' }],
  // Not Cloud Control's join: `(id) => ({UniqueId: 'main'})`.
  'AWS::LakeFormation::DataLakeSettings': ['123456789012|main', {}],
};

describe('entries read the id Cloud Control stores as well (#9853)', () => {
  it.each(COMPOSITES.filter(([type]) => Object.hasOwn(COMPOSITE_ID_SPLITTERS, type)))(
    '%s',
    async (type, fields) => {
      const [id, properties] = JOINED[type] ?? [
        fields.map((_, i) => `value${i}`).join('|'),
        Object.fromEntries(fields.map((field, i) => [field, `value${i}`])),
      ];
      const { identifier, reason } = await plan(type, fields, id, properties);
      expect(reason).toBeUndefined();
      expect(Object.values(identifier!).sort()).toEqual(id.split('|').sort());
      expect(fields.map((field) => identifier![field]).join('|')).toBe(id);
    }
  );
});

describe('entries for types an SDK provider or Cloud Control may create (#9853)', () => {
  const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/prod/web';
  it.each([
    [ARN, { Cluster: 'prod' }, { ServiceArn: ARN, Cluster: 'prod' }],
    [ARN, {}, { ServiceArn: ARN, Cluster: 'prod' }],
    [
      'arn:aws:ecs:us-east-1:123456789012:service/web',
      {},
      { ServiceArn: 'arn:aws:ecs:us-east-1:123456789012:service/web', Cluster: 'default' },
    ],
    [`${ARN}|prod`, {}, { ServiceArn: ARN, Cluster: 'prod' }],
  ])('AWS::ECS::Service %s %o', (id, properties, expected) => {
    expect(COMPOSITE_ID_SPLITTERS['AWS::ECS::Service']!(id, properties).resourceIdentifier).toEqual(
      expected
    );
  });

  it('AWS::ECS::Service keeps a recorded cluster ARN and refuses another cluster', () => {
    const split = COMPOSITE_ID_SPLITTERS['AWS::ECS::Service']!;
    const clusterArn = 'arn:aws:ecs:us-east-1:123456789012:cluster/prod';
    expect(split(ARN, { Cluster: clusterArn }).resourceIdentifier['Cluster']).toBe(clusterArn);
    expect(() => split(ARN, { Cluster: 'dev' })).toThrow('not in the recorded Cluster');
  });

  it('AWS::ApiGateway::BasePathMapping names an omitted path (none) and refuses an empty one', () => {
    const split = COMPOSITE_ID_SPLITTERS['AWS::ApiGateway::BasePathMapping']!;
    expect(split('d.example.com|', { DomainName: 'd.example.com' })).toEqual({
      resourceIdentifier: { DomainName: 'd.example.com', BasePath: '(none)' },
      propertiesOverlay: { DomainName: 'd.example.com' },
    });
    expect(split('d.example.com|v1', { BasePath: 'v1' }).resourceIdentifier['BasePath']).toBe('v1');
    expect(() => split('d.example.com|', { BasePath: '' })).toThrow('remove basePath from the app');
  });

  it('AWS::Glue::Connection keeps a | of the name', () => {
    const split = COMPOSITE_ID_SPLITTERS['AWS::Glue::Connection']!;
    const properties = { CatalogId: '123456789012' };
    expect(split('a|b', properties).resourceIdentifier['Name']).toBe('a|b');
    expect(split('123456789012|a', properties).resourceIdentifier['Name']).toBe('a');
  });

  it.each(['web', `${ARN}|`, `${ARN}|a|b`])('AWS::ECS::Service refuses %s', (id) => {
    expect(() => COMPOSITE_ID_SPLITTERS['AWS::ECS::Service']!(id, {})).toThrow('expected a service ARN');
  });

  it.each([
    [
      'arn:aws:wafv2:us-east-1:123456789012:global/webacl/acl/id1',
      { Name: 'acl', Id: 'id1', Scope: 'CLOUDFRONT' },
    ],
    ['acl|id1|REGIONAL', { Name: 'acl', Id: 'id1', Scope: 'REGIONAL' }],
  ])('AWS::WAFv2::WebACL %s', (id, expected) => {
    expect(COMPOSITE_ID_SPLITTERS['AWS::WAFv2::WebACL']!(id, {}).resourceIdentifier).toEqual(expected);
  });

  it('AWS::WAFv2::WebACL refuses another ARN or a stale record', () => {
    const split = COMPOSITE_ID_SPLITTERS['AWS::WAFv2::WebACL']!;
    expect(() => split('arn:aws:wafv2:us-east-1:123456789012:regional', {})).toThrow(
      'does not hold one value for each of'
    );
    expect(() => split('acl|id1|REGIONAL', { Name: 'other' })).toThrow('the recorded Name');
  });
});
