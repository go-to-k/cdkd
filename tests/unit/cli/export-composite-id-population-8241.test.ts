/**
 * go-to-k/cdkd#8241: `cdkd export`'s two hand-written identifier tables in
 * `composite-id-splitters.ts`, held to the registry rather than to the types
 * someone happened to export.
 *
 * - `COMPOSITE_ID_SPLITTERS`: the population is every type whose
 *   `primaryIdentifier` has more than one member in the registry capture
 *   `tests/fixtures/cfn-primary-identifiers.json` (the daily coverage refresh
 *   re-captures it; it is what `DescribeType` answers at export time).
 *   `@aws-cdk/aws-service-spec` is read as an independent check: a type it
 *   calls composite must be composite in the capture too. Each has a splitter or
 *   a mechanical verdict (cdkd never deploys it, export never imports it, or
 *   only Cloud Control manages it, so its physical id is the joined identifier,
 *   go-to-k/cdkd#9853). Without either, export refuses the type with the
 *   "composite primary identifier" error; a splitter whose type turned
 *   single-member would be skipped, and the single-key path would send the
 *   whole joined physical id as the identifier. Each splitter's output, on a
 *   sample physical id, must be the identifier the sample expects; each expected identifier is written with the registry's
 *   members in the registry's order, so a registry change to either fails.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import { COMPOSITE_ID_SPLITTERS } from '../../../src/cli/commands/export/composite-id-splitters.js';
import {
  MEASURED_WITHOUT_READ_HANDLER,
  physicalIdIsNotImportIdentifier,
} from '../../../src/cli/commands/export/type-schema.js';
import { IMPORT_UNSUPPORTED_RECREATABLE_TYPES } from '../../../src/cli/commands/export/plan-types.js';
import { loadProviderRegistries } from '../_provider-registries.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';
import { SPEC_ONLY } from '../../../scripts/registry-spec-gap.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');

const REGISTRIES = Object.values(loadProviderRegistries());
const hasSdkProvider = (type: string): boolean =>
  REGISTRIES.some((registry) => registry.getRegisteredTypes().includes(type));

const readFixture = (name: string): unknown =>
  JSON.parse(readFileSync(resolve(REPO, 'tests/fixtures', name), 'utf8'));

/** The us-east-1 capture, with the types only another region's registry lists. */
const REGISTRY: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(
    Object.entries(
      (readFixture('cfn-registry-primary-identifiers.json') as { types: Record<string, readonly string[]> }).types
    ).map(([type, paths]) => [type, paths.map((path) => path.replace(/^\/properties\//, ''))])
  ),
  ...(readFixture('cfn-primary-identifiers.json') as { primaryIdentifiers: Record<string, readonly string[]> })
    .primaryIdentifiers,
};

const SPEC = (
  createRequire(import.meta.url)('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => {
      all(kind: 'resource'): ReadonlyArray<{
        readonly cloudFormationType: string;
        readonly primaryIdentifier?: readonly string[];
      }>;
    };
  }
).loadAwsServiceSpecSync();

const CANDIDATES: ReadonlySet<string> = new Set(
  Object.entries(REGISTRY)
    .filter(([, ids]) => ids.length > 1)
    .map(([type]) => type)
);
const SPEC_COMPOSITES: readonly string[] = SPEC.all('resource')
  .filter(
    (r) =>
      !r.cloudFormationType.startsWith('AWS::Serverless::') && (r.primaryIdentifier ?? []).length > 1
  )
  .map((r) => r.cloudFormationType);

const hasSplitter = (type: string): boolean => Object.hasOwn(COMPOSITE_ID_SPLITTERS, type);

/** A verdict read from the code: export never builds this type's import identifier. */
function mechanicalVerdict(type: string): string | undefined {
  if (isNonProvisionable(type)) return 'not provisionable';
  if (IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(type)) return 'export re-creates it, never imports';
  if (MEASURED_WITHOUT_READ_HANDLER.has(type)) return 'no read handler, so CloudFormation refuses its IMPORT';
  if (physicalIdIsNotImportIdentifier(type) !== undefined) return 'export refuses it: its physical id is not the import identifier';
  if (!hasSdkProvider(type)) return 'Cloud Control only: its physical id is the joined identifier';
  return undefined;
}

describe('export composite-id splitters: one verdict per registry composite (#8241)', () => {
  it('reads a non-trivial population', () => {
    // Literal floors, not read from the pool they guard.
    expect(Object.keys(REGISTRY).length).toBeGreaterThanOrEqual(1800);
    expect(CANDIDATES.size).toBeGreaterThanOrEqual(300);
    expect(SPEC_COMPOSITES.length).toBeGreaterThanOrEqual(300);
  });

  it('every type the spec calls composite is composite in the registry capture', () => {
    expect(
      SPEC_COMPOSITES.filter((t) => !CANDIDATES.has(t) && !Object.hasOwn(SPEC_ONLY, `type ${t}`)),
      'the spec and the capture disagree: re-read the type (DescribeType answers export from the registry), ' +
        'then refresh the capture, or give a type AWS withdrew its SPEC_ONLY reason'
    ).toEqual([]);
  });

  it('every splitter is for a type the registry identifies by several members', () => {
    const single = Object.keys(COMPOSITE_ID_SPLITTERS).filter(
      (type) => (REGISTRY[type]?.length ?? 0) < 2
    );
    expect(
      single,
      'export takes the single-key path for these, so the splitter never runs and the joined ' +
        'physical id would go out as the identifier: re-read the type and fix or drop the splitter'
    ).toEqual([]);
  });

  it('every composite type an SDK provider creates has a splitter or a verdict', () => {
    const sdkComposites = [...CANDIDATES].filter(hasSdkProvider);
    expect(sdkComposites.length).toBeGreaterThanOrEqual(20);
    expect(
      sdkComposites.filter((t) => !hasSplitter(t) && mechanicalVerdict(t) === undefined).sort(),
      'an SDK provider chooses its own physical id, so export cannot take it for the joined identifier: ' +
        "add a COMPOSITE_ID_SPLITTERS entry from the provider's physical id format"
    ).toEqual([]);
  });
});

/**
 * One physical id (and the recorded properties a splitter reads) per splitter,
 * in a shape cdkd records, with the identifier it must build, keyed in the
 * registry's member order. A new splitter needs a sample here.
 */
const SPLITTER_SAMPLES: Readonly<
  Record<string, [string, Record<string, unknown>, Record<string, string>]>
> = {
  'AWS::ApiGateway::Method': [
    'api123|res456|GET',
    {},
    { RestApiId: 'api123', ResourceId: 'res456', HttpMethod: 'GET' },
  ],
  'AWS::ApiGateway::Resource': [
    'api123|res456',
    { RestApiId: 'api123' },
    { RestApiId: 'api123', ResourceId: 'res456' },
  ],
  'AWS::EC2::VPCGatewayAttachment': [
    'igw-0abc|vpc-0abc',
    { InternetGatewayId: 'igw-0abc' },
    { AttachmentType: 'IGW', VpcId: 'vpc-0abc' },
  ],
  'AWS::EC2::VPCCidrBlock': [
    'vpc-cidr-assoc-0abc|vpc-0abc',
    {},
    { Id: 'vpc-cidr-assoc-0abc', VpcId: 'vpc-0abc' },
  ],
  'AWS::EC2::Route': [
    'rtb-abc123|0.0.0.0/0',
    { DestinationCidrBlock: '0.0.0.0/0' },
    { RouteTableId: 'rtb-abc123', CidrBlock: '0.0.0.0/0' },
  ],
  'AWS::EC2::EIP': [
    '52.1.2.3|eipalloc-0abc123def456789a',
    {},
    { PublicIp: '52.1.2.3', AllocationId: 'eipalloc-0abc123def456789a' },
  ],
  'AWS::ApiGateway::Deployment': [
    'dep123|api-xyz',
    {},
    { DeploymentId: 'dep123', RestApiId: 'api-xyz' },
  ],
  'AWS::ApiGateway::Stage': ['api-xyz|prod', {}, { RestApiId: 'api-xyz', StageName: 'prod' }],
  'AWS::ApiGateway::Authorizer': [
    'auth123',
    { RestApiId: 'api-xyz' },
    { RestApiId: 'api-xyz', AuthorizerId: 'auth123' },
  ],
  'AWS::ApiGateway::Model': ['api-xyz|MyModel', {}, { RestApiId: 'api-xyz', Name: 'MyModel' }],
  'AWS::ApiGateway::RequestValidator': [
    'api-xyz|rv123',
    {},
    { RestApiId: 'api-xyz', RequestValidatorId: 'rv123' },
  ],
  'AWS::ApiGatewayV2::Integration': [
    'integabc123',
    { ApiId: 'api123' },
    { ApiId: 'api123', IntegrationId: 'integabc123' },
  ],
  'AWS::ApiGatewayV2::Route': [
    'routedef456',
    { ApiId: 'api123' },
    { ApiId: 'api123', RouteId: 'routedef456' },
  ],
  'AWS::CustomerProfiles::IntentDefinition': [
    'my-domain|DEFAULT',
    {},
    { DomainName: 'my-domain', IntentDomain: 'DEFAULT' },
  ],
  'AWS::S3Tables::Namespace': [
    'arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket|analytics',
    {},
    {
      TableBucketARN: 'arn:aws:s3tables:us-east-1:123456789012:bucket/my-bucket',
      Namespace: 'analytics',
    },
  ],
  'AWS::ApiGatewayV2::Stage': ['apicc|prod', {}, { ApiId: 'apicc', StageName: 'prod' }],
  'AWS::Lambda::EventInvokeConfig': [
    'my-fn|$LATEST',
    {},
    { FunctionName: 'my-fn', Qualifier: '$LATEST' },
  ],
  'AWS::Lambda::Permission': [
    'MyStatement',
    { FunctionName: 'my-fn' },
    { FunctionName: 'my-fn', Id: 'MyStatement' },
  ],
  // CloudFormation refuses to import any id but `main` (measured, #8998).
  'AWS::LakeFormation::DataLakeSettings': [
    '123456789012|2d0a3ba6-b0aa-430f-8f2a-b730b681ed18',
    {},
    { CatalogId: '123456789012', UniqueId: 'main' },
  ],
  'AWS::AppSync::ApiKey': ['abc123|da2-key456', {}, { ApiId: 'abc123', ApiKeyId: 'da2-key456' }],
  'AWS::Cognito::UserPoolClient': [
    'us-east-1_Abc123|1example23456789',
    {},
    { UserPoolId: 'us-east-1_Abc123', ClientId: '1example23456789' },
  ],
  'AWS::Cognito::UserPoolDomain': [
    'us-east-1_Abc123|my-app-x1',
    {},
    { UserPoolId: 'us-east-1_Abc123', Domain: 'my-app-x1' },
  ],
  'AWS::ApiGatewayV2::Authorizer': [
    'auth123|api123',
    { ApiId: 'api123' },
    { AuthorizerId: 'auth123', ApiId: 'api123' },
  ],
  'AWS::ApiGateway::BasePathMapping': [
    'api.example.com|',
    { DomainName: 'api.example.com' },
    { DomainName: 'api.example.com', BasePath: '(none)' },
  ],
  'AWS::ECS::Service': [
    'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
    { Cluster: 'my-cluster' },
    {
      ServiceArn: 'arn:aws:ecs:us-east-1:123456789012:service/my-cluster/my-service',
      Cluster: 'my-cluster',
    },
  ],
  'AWS::WAFv2::WebACL': [
    'arn:aws:wafv2:us-east-1:123456789012:regional/webacl/my-acl/a1b2c3',
    { Scope: 'REGIONAL' },
    { Name: 'my-acl', Id: 'a1b2c3', Scope: 'REGIONAL' },
  ],
  'AWS::AppConfig::Environment': [
    'abc1234|def5678',
    { ApplicationId: 'abc1234' },
    { ApplicationId: 'abc1234', EnvironmentId: 'def5678' },
  ],
  'AWS::EMR::InstanceFleetConfig': [
    'if-2ABCDEF',
    { ClusterId: 'j-1ABCDEF' },
    { ClusterId: 'j-1ABCDEF', InstanceFleetId: 'if-2ABCDEF' },
  ],
  'AWS::EMR::InstanceGroupConfig': [
    'ig-2ABCDEF',
    { JobFlowId: 'j-1ABCDEF' },
    { InstanceGroupId: 'ig-2ABCDEF', JobFlowId: 'j-1ABCDEF' },
  ],
  'AWS::Glue::Connection': [
    'my-connection',
    { CatalogId: '123456789012' },
    { CatalogId: '123456789012', Name: 'my-connection' },
  ],
};

describe('export composite-id splitters build the registry identifier (#8241)', () => {
  it.each(['my-domain', 'my-domain|', '|DEFAULT', 'a|b|DEFAULT'])(
    'refuses an intent definition id of another shape: %s',
    (id) => {
      expect(() => COMPOSITE_ID_SPLITTERS['AWS::CustomerProfiles::IntentDefinition']!(id, {})).toThrow(
        "expected '<domainName>|<intentDomain>'"
      );
    }
  );

  it('every splitter has a sample, keyed by the registry members in the registry order', () => {
    expect(Object.keys(SPLITTER_SAMPLES).sort()).toEqual(Object.keys(COMPOSITE_ID_SPLITTERS).sort());
    const wrong = Object.entries(SPLITTER_SAMPLES)
      .filter(([type, [, , expected]]) => JSON.stringify(Object.keys(expected)) !== JSON.stringify(REGISTRY[type]))
      .map(([type, [, , expected]]) => `${type}: ${Object.keys(expected).join(',')} vs ${JSON.stringify(REGISTRY[type])}`);
    expect(
      wrong,
      'the registry changed the members or their order: Cloud Control joins a composite id in that order, ' +
        'so re-read the splitter, then update its sample'
    ).toEqual([]);
  });

  it('every splitter splits its sample into those members and values', () => {
    for (const [type, [physicalId, properties, expected]] of Object.entries(SPLITTER_SAMPLES)) {
      expect(COMPOSITE_ID_SPLITTERS[type]!(physicalId, properties).resourceIdentifier, type).toEqual(
        expected
      );
    }
  });
});
