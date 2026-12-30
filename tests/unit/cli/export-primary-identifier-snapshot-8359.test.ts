/**
 * go-to-k/cdkd#8359: every reader of a type's `primaryIdentifier` answers from
 * the committed every-type snapshot when `DescribeType` cannot (AWS Emulator's
 * registry answers `TypeNotFoundException` for most Cloud Control types, and a
 * schema WITHOUT `primaryIdentifier` for Lambda Version / Alias, Events
 * Connection / ApiDestination and CloudWatch CompositeAlarm).
 *
 * The subject is the population, not the measured types: each reader is
 * driven over EVERY snapshot type, for both emulator shapes, and must return
 * the snapshot through the parse it applies to a live schema.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockSend } }),
}));

import {
  fetchPrimaryIdentifier,
  MEASURED_WITHOUT_READ_HANDLER,
} from '../../../src/cli/commands/export/type-schema.js';
import { buildImportPlan } from '../../../src/cli/commands/export.js';
import {
  clearPrimaryIdentifierCache,
  getPrimaryIdentifierFields,
  toCloudControlIdentifier,
} from '../../../src/provisioning/cc-import-identifier.js';
import { ccIdentifierFromSdkRecord } from '../../../src/provisioning/cc-identifier-from-sdk.js';
import { ccIdentifierIsUnique } from '../../../src/deployment/cc-pending-requests.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { hasNoRegistrySchema } from '../../../src/provisioning/describe-type.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { renderPrimaryIdentifierSnapshot } from '../../../scripts/gen-property-coverage.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

const typeNotFound = (): never => {
  throw Object.assign(new Error('Type not found'), { name: 'TypeNotFoundException' });
};
/** The emulator's answer for Lambda Version / Alias: a schema naming no identifier. */
const schemaWithoutIdentifier = async (): Promise<unknown> => ({
  Schema: JSON.stringify({ typeName: 'X', properties: { A: { type: 'string' } } }),
  ProvisioningType: 'FULLY_MUTABLE',
});
const client = (send: () => unknown): AwsClients['cloudFormation'] =>
  ({ send: async () => send() }) as unknown as AwsClients['cloudFormation'];

/** A schema naming an EMPTY identifier list: no answer either. */
const schemaWithEmptyIdentifier = async (): Promise<unknown> => ({
  Schema: JSON.stringify({ typeName: 'X', primaryIdentifier: [], properties: {} }),
  ProvisioningType: 'FULLY_MUTABLE',
});
/** A response carrying no schema at all. */
const noSchema = async (): Promise<unknown> => ({ ProvisioningType: 'FULLY_MUTABLE' });

const SHAPES: Array<[string, () => unknown]> = [
  ['TypeNotFoundException', typeNotFound],
  ['a schema without primaryIdentifier', schemaWithoutIdentifier],
  ['a schema with an empty primaryIdentifier', schemaWithEmptyIdentifier],
  ['no schema', noSchema],
];

const TYPES = [...PRIMARY_IDENTIFIER_SNAPSHOT.keys()];

/** The export parse: every pointer, `/properties/` stripped and a nested one dotted. */
const exportFields = (type: string): string[] =>
  PRIMARY_IDENTIFIER_SNAPSHOT.get(type)!.map((p) =>
    p.replace(/^\/properties\//, '').replaceAll('/', '.')
  );
/**
 * The import parse: top-level pointers in order, `undefined` when any is nested
 * or the type is one cdkd never asks the registry about.
 */
const importFields = (type: string): string[] | undefined => {
  if (hasNoRegistrySchema(type)) return undefined;
  const fields = exportFields(type);
  return fields.some((f) => f.includes('.')) ? undefined : fields;
};

describe('the primary-identifier snapshot covers the registry (#8359)', () => {
  it('holds every type of the create-only snapshot, and no other', () => {
    // Literal floor, not read from the pool it guards.
    expect(PRIMARY_IDENTIFIER_SNAPSHOT.size).toBeGreaterThanOrEqual(1900);
    expect([...CREATE_ONLY_PATHS_SNAPSHOT.keys()].filter((t) => !PRIMARY_IDENTIFIER_SNAPSHOT.has(t))).toEqual([]);
    expect(TYPES.filter((t) => !CREATE_ONLY_PATHS_SNAPSHOT.has(t))).toEqual([]);
  });

  it('holds the types the emulator export was measured refusing', () => {
    for (const type of [
      'AWS::CloudWatch::Dashboard',
      'AWS::Logs::MetricFilter',
      'AWS::Logs::SubscriptionFilter',
      'AWS::Logs::ResourcePolicy',
      'AWS::Logs::QueryDefinition',
      'AWS::Logs::LogStream',
      'AWS::EC2::LaunchTemplate',
      'AWS::Cognito::UserPoolClient',
      'AWS::Cognito::UserPoolGroup',
      'AWS::Cognito::IdentityPool',
      'AWS::Redshift::Cluster',
      'AWS::ElastiCache::ParameterGroup',
      'AWS::Athena::WorkGroup',
      'AWS::AppConfig::Application',
      'AWS::SES::EmailIdentity',
      'AWS::SNS::TopicInlinePolicy',
      'AWS::SQS::QueueInlinePolicy',
      'AWS::Lambda::Version',
      'AWS::Lambda::Alias',
      'AWS::Events::Connection',
      'AWS::Events::ApiDestination',
      'AWS::CloudWatch::CompositeAlarm',
    ]) {
      expect(PRIMARY_IDENTIFIER_SNAPSHOT.get(type)?.length, type).toBeGreaterThan(0);
    }
  });
});

describe.each(SHAPES)('with DescribeType answering %s', (_label, answer) => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockImplementation(async () => answer());
    clearPrimaryIdentifierCache();
  });

  it('export fetchPrimaryIdentifier answers every snapshot type from the snapshot', async () => {
    const cfn = client(answer);
    const wrong: string[] = [];
    for (const type of TYPES) {
      const got = await fetchPrimaryIdentifier(type, cfn).then(
        (entry) => entry,
        (e: unknown) => (e as Error).message
      );
      const expected = MEASURED_WITHOUT_READ_HANDLER.has(type)
        ? 'refused'
        : { fields: exportFields(type), importSupport: 'unknown' };
      const actual =
        typeof got === 'string' ? (got.includes('primary identifier unknown') ? 'refused' : got) : got;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) wrong.push(type);
    }
    expect(wrong).toEqual([]);
  });

  it('import getPrimaryIdentifierFields answers every snapshot type in schema order', async () => {
    const wrong: string[] = [];
    for (const type of TYPES) {
      const got = await getPrimaryIdentifierFields(type);
      if (JSON.stringify(got) !== JSON.stringify(importFields(type))) wrong.push(type);
    }
    expect(wrong).toEqual([]);
    // The population holds both arms: a composite and a nested identifier.
    expect(TYPES.filter((t) => (importFields(t)?.length ?? 0) > 1).length).toBeGreaterThan(300);
    expect(TYPES.filter((t) => importFields(t) === undefined).length).toBeGreaterThan(0);
  });

  it('cdkd import completes a composite Cloud Control identifier in schema order', async () => {
    const fields = await getPrimaryIdentifierFields('AWS::EC2::VPCCidrBlock');
    expect(fields).toEqual(['Id', 'VpcId']);
    expect(
      toCloudControlIdentifier({
        resourceType: 'AWS::EC2::VPCCidrBlock',
        logicalId: 'Cidr',
        physicalId: 'vpc-cidr-assoc-1',
        properties: { VpcId: 'vpc-1' },
        fields,
      })
    ).toBe('vpc-cidr-assoc-1|vpc-1');
  });

  it('the SDK-to-Cloud-Control move composes the identifier the live schema would', async () => {
    const record = {
      resourceType: 'AWS::EC2::VPCCidrBlock',
      physicalId: 'vpc-cidr-assoc-1',
      properties: { VpcId: 'vpc-1' },
      attributes: { Id: 'vpc-cidr-assoc-1' },
    };
    const offline = await ccIdentifierFromSdkRecord(record);
    clearPrimaryIdentifierCache();
    mockSend.mockImplementation(async () => ({
      Schema: JSON.stringify({ primaryIdentifier: ['/properties/Id', '/properties/VpcId'] }),
    }));
    const live = await ccIdentifierFromSdkRecord(record);
    expect(live).toBe('vpc-cidr-assoc-1|vpc-1');
    expect(offline).toBe(live);
  });

  it('an abandoned create is still kept: uniqueness also needs the live read-only list', async () => {
    clearReadOnlyPropertiesCache();
    expect(
      await ccIdentifierIsUnique({
        resourceType: 'AWS::EC2::VPCCidrBlock',
        identifier: 'vpc-cidr-assoc-0abc|vpc-1',
        attemptedProperties: { VpcId: 'vpc-1' },
        logicalId: 'Cidr',
        stackName: 'S',
        stackInstanceId: undefined,
      })
    ).toBe(false);
  });

  it('export plans the stack the issue was blocked on', async () => {
    const state: StackState = {
      version: 8,
      stackName: 'MyStack',
      region: 'us-east-1',
      resources: {
        Dashboard: {
          physicalId: 'my-dashboard',
          resourceType: 'AWS::CloudWatch::Dashboard',
          properties: {},
          attributes: {},
          dependencies: [],
        },
        Version: {
          physicalId: 'arn:aws:lambda:us-east-1:123456789012:function:fn:1',
          resourceType: 'AWS::Lambda::Version',
          properties: {},
          attributes: {},
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    };
    const template = {
      Resources: {
        Dashboard: { Type: 'AWS::CloudWatch::Dashboard', Properties: { DashboardBody: '{}' } },
        Version: { Type: 'AWS::Lambda::Version', Properties: { FunctionName: 'fn' } },
      },
    };
    const plan = await buildImportPlan(state, template, client(answer), 'MyStack');
    expect(plan.blocked).toEqual([]);
    expect(
      Object.fromEntries(plan.phase1Imports.map((r) => [r.logicalId, r.resourceIdentifier]))
    ).toEqual({
      Dashboard: { DashboardName: 'my-dashboard' },
      Version: { FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn:1' },
    });
  });
});

describe('a live identifier still wins over the snapshot (#8359)', () => {
  it('export and import read the live primaryIdentifier when one is named', async () => {
    const live = async (): Promise<unknown> => ({
      Schema: JSON.stringify({ primaryIdentifier: ['/properties/Live'], handlers: { read: {} } }),
    });
    mockSend.mockReset();
    mockSend.mockImplementation(live);
    clearPrimaryIdentifierCache();
    expect(await fetchPrimaryIdentifier('AWS::CloudWatch::Dashboard', client(live))).toEqual({
      fields: ['Live'],
      importSupport: 'importable',
    });
    expect(await getPrimaryIdentifierFields('AWS::CloudWatch::Dashboard')).toEqual(['Live']);
  });

  it('a type outside the snapshot stays unknown', async () => {
    mockSend.mockReset();
    mockSend.mockImplementation(async () => typeNotFound());
    clearPrimaryIdentifierCache();
    await expect(fetchPrimaryIdentifier('AWS::Nope::Thing', client(typeNotFound))).rejects.toThrow(
      'primary identifier unknown'
    );
    expect(await getPrimaryIdentifierFields('AWS::Nope::Thing')).toBeUndefined();
  });
});

describe('renderPrimaryIdentifierSnapshot (#8359)', () => {
  const fixture = (resourceType: string, primaryIdentifier: string[]) => ({
    file: `${resourceType.replace(/::/g, '-')}.json`,
    fixture: {
      resourceType,
      generatedAt: '2026-12-15',
      properties: [],
      readOnlyProperties: [],
      primaryIdentifier,
    },
  });

  it('keeps schema order and adds a single-member fixture-only type', () => {
    const out = renderPrimaryIdentifierSnapshot(
      [fixture('AWS::A::B', ['Z', 'A']), fixture('AWS::Gone::One', ['Arn'])],
      { 'AWS::A::B': [] },
      { 'AWS::A::B': ['/properties/Z', '/properties/A'] }
    );
    expect(out).toContain('["AWS::A::B", ["/properties/Z","/properties/A"]]');
    expect(out).toContain('["AWS::Gone::One", ["/properties/Arn"]]');
  });

  it('refuses a type set that differs from the create-only capture, in either direction', () => {
    expect(() => renderPrimaryIdentifierSnapshot([], { 'AWS::A::B': [] }, {})).toThrow(
      'hold different types'
    );
    expect(() =>
      renderPrimaryIdentifierSnapshot([], {}, { 'AWS::A::B': ['/properties/Id'] })
    ).toThrow('hold different types');
  });

  it('refuses a composite fixture-only type, whose order the fixture lost', () => {
    expect(() =>
      renderPrimaryIdentifierSnapshot([fixture('AWS::Gone::Two', ['A', 'B'])], {}, {})
    ).toThrow('composite, order unknown');
  });

  it('refuses a fixture that disagrees with the registry capture', () => {
    expect(() =>
      renderPrimaryIdentifierSnapshot(
        [fixture('AWS::A::B', ['Other'])],
        { 'AWS::A::B': [] },
        { 'AWS::A::B': ['/properties/Id'] }
      )
    ).toThrow('differs from the registry capture');
  });
});
