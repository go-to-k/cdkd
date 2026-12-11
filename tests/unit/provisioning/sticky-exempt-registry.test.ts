import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  ProviderRegistry,
  STICKY_CC_MIGRATION_EXEMPT,
  type StickyExemptEntry,
} from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { PROPERTY_COVERAGE_BY_TYPE } from '../../../src/provisioning/property-coverage.generated.js';

const providerClasses = await loadProviderClasses();

/**
 * Hygiene fence over the sticky-CC exemption table (issue #2719).
 *
 * The table's whole claim is that a type was admitted on EVIDENCE rather than
 * on an argument: physicalId parity between the Cloud Control handler and the
 * SDK provider is an empirical, per-type fact -- what CC mints as `Identifier`
 * versus what the provider stores as `physicalId` -- and it is false in
 * general. Asserting it from provider source is not the same as observing it
 * on a live resource.
 *
 * The `integFixture` assertions are what make that claim cost something. A
 * comment saying "parity verified" is free; an entry must name a fixture that
 * EXISTS and has RUN at least once. That does not prove the parity arm itself
 * ran: an entry naming a fixture that ran before its arm was added passes
 * here, so the real-AWS run of that arm stays a merge condition for the PR
 * adding the entry.
 *
 * What this deliberately does NOT do: judge freshness. A fixture that ran
 * eight months ago satisfies these assertions. Freshness is the `integ-destroy`
 * marker's 14-day TTL, and duplicating it here would red the unit suite for a
 * reason no code change caused.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LEDGER = join(repoRoot, 'docs', '_generated', 'integ-last-run.tsv');

/** Test names with at least one recorded run, from the committed ledger. */
function ledgerTestNames(): Set<string> {
  const rows = readFileSync(LEDGER, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'));
  // A floor, because "the ledger stopped parsing" and "no entry has run" are
  // the same green without it -- the failure this whole file exists to avoid.
  expect(
    rows.length,
    `${LEDGER}: parsed ${rows.length} rows. The ledger is a committed file with hundreds of ` +
      `rows, so a low count means the parse broke, not that runs stopped.`,
  ).toBeGreaterThan(50);
  return new Set(rows.map((l) => l.split('\t')[0]!.trim()));
}

const entries = (): Array<[string, StickyExemptEntry]> => [...STICKY_CC_MIGRATION_EXEMPT];

describe('sticky-CC exemption table', () => {
  it('is not empty (a vacuous table would satisfy every assertion below)', () => {
    expect(entries().length).toBeGreaterThan(0);
  });

  it('every entry names a resource type, not a bare service or a typo', () => {
    for (const [type] of entries()) {
      expect(type, `${type} is not an AWS::Service::Type literal`).toMatch(
        /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/,
      );
    }
  });

  it('every entry declares a known mode', () => {
    for (const [type, e] of entries()) {
      expect(['cc-broken', 'sdk-coverage'], `${type} has mode ${e.mode}`).toContain(e.mode);
    }
  });

  it("every 'sdk-coverage' entry's type has an EMPTY sdkUnwired map (the admission premise, issue #3413)", () => {
    // The premise docs/provider-rules.md step 1 states is a MOVING one: the
    // daily schema refresh regenerates `property-coverage.generated.ts`, and
    // a property AWS publishes that the provider does not write lands as a
    // drop with nothing turning the refresh PR red — measured on
    // `AWS::SNS::Topic` / `MaximumMessageSize` (2026-09-18). A drop on an
    // admitted type makes the both-bags gate live and `cdkd diff`'s sticky
    // annotation reachable under --allow-unsupported-properties, so the
    // refresh that lands it owes the wiring in the same cycle; this is what
    // makes that a red check rather than a sentence.
    const sdkCoverage = entries().filter(([, e]) => e.mode === 'sdk-coverage');
    expect(sdkCoverage.length, 'no sdk-coverage entry — the assertion below would be vacuous').toBeGreaterThan(0);
    for (const [type] of sdkCoverage) {
      const coverage = PROPERTY_COVERAGE_BY_TYPE.get(type);
      expect(coverage, `${type} has no property-coverage row`).toBeDefined();
      expect(
        [...coverage!.sdkUnwired.keys()],
        `${type} is admitted as 'sdk-coverage' on the premise that it has NO SDK-unwired properties, but ` +
          `property-coverage.generated.ts now lists some. Wire them into the provider (or ` +
          `declare them unhandledByDesign with a reason) in the same change that landed them.`
      ).toEqual([]);
    }
  });

  it('every entry cites the issue that admitted it', () => {
    for (const [type, e] of entries()) {
      expect(e.issue, `${type} must cite the admitting issue as a URL`).toMatch(
        /^https:\/\/github\.com\/go-to-k\/cdkd\/issues\/\d+$/,
      );
    }
  });

  it('every entry states what BOTH layers store as physicalId', () => {
    for (const [type, e] of entries()) {
      // Prose, so this can only check that a human wrote something specific.
      // The real check is the fixture below: a claim nobody ran is refused.
      expect(
        e.physicalIdForm.length,
        `${type}: physicalIdForm must say what the id actually IS, for a reviewer`,
      ).toBeGreaterThan(30);
    }
  });

  it('an entry declaring a normalizer says so in physicalIdForm (go-to-k/cdkd#5654)', () => {
    // A normalizer is the declared exception to parity, so the prose a
    // reviewer reads must not describe parity for it.
    const normalized = entries().filter(([, e]) => e.normalizeCcPhysicalId !== undefined);
    expect(normalized.map(([type]) => type)).toEqual(
      expect.arrayContaining([
        'AWS::ECS::Service',
        'AWS::ApiGateway::Authorizer',
        'AWS::ApiGateway::Stage',
        'AWS::ApiGatewayV2::Stage',
        'AWS::ApiGatewayV2::Integration',
        'AWS::ApiGatewayV2::Route',
        'AWS::ApiGatewayV2::Authorizer',
        'AWS::AppSync::GraphQLApi',
        'AWS::S3Vectors::VectorBucket',
      ]),
    );
    for (const [type, e] of normalized) {
      expect(e.physicalIdForm, `${type}: physicalIdForm must name the normalizer`).toContain(
        'normalizeCcPhysicalId',
      );
      expect(e.physicalIdForm, `${type}: a normalized type does not store one id in both layers`).not.toMatch(
        /^both layers store/,
      );
    }
  });

  it('every entry names an integ fixture DIRECTORY that exists', () => {
    for (const [type, e] of entries()) {
      // A DIRECTORY, not merely a path. `existsSync` was the first spelling and
      // it accepts a file: `tests/integration/s3-versions.sh` is a loose script
      // sitting beside the fixture dirs, and it satisfied "exists" while being
      // nothing a run could name. Found by probing this fence with the only
      // path in the tree that is present here but absent from the ledger.
      let isDir = false;
      try {
        isDir = statSync(join(repoRoot, 'tests', 'integration', e.integFixture)).isDirectory();
      } catch {
        isDir = false;
      }
      expect(
        isDir,
        `${type} names integ fixture "${e.integFixture}", which is not a directory under ` +
          `tests/integration/. The fixture is the evidence for physicalId parity; an entry ` +
          `naming one that does not exist is an unverified claim with a citation stapled to it.`,
      ).toBe(true);
    }
  });

  it('every entry names a type that actually HAS an SDK provider', () => {
    // The third leg of the admission bar, and the one the first revision of
    // this file left out. An exemption's entire purpose is to send a resource
    // BACK to its SDK provider; for a type with none registered, rule 2 falls
    // through and rules 3-7 route it to Cloud Control anyway. The entry then
    // does nothing, silently, while reading as a shipped capability -- and
    // `physicalIdForm` would be describing a provider that does not exist.
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    for (const [type] of entries()) {
      expect(
        registry.getProviderType(type),
        `${type} carries a sticky-CC exemption but has no registered SDK provider, so the ` +
          `exemption can never route it anywhere new — rule 2 falls through and the type ` +
          `lands back on Cloud Control by another door.`,
      ).toBe('sdk');
    }
  });

  it.each([
    ['AWS::EFS::MountTarget', { IpAddress: '10.0.0.100' }],
    ['AWS::Route53::HostedZone', { DelegationSetId: 'N0123456789' }],
    ['AWS::ECS::Service', { Cluster: 'c', DesiredCount: 0, GatewayConnectors: [] }],
    // go-to-k/cdkd#6454, one property bag each as the integ fixture declares it.
    ['AWS::EC2::SecurityGroup', { GroupDescription: 'd', VpcId: 'vpc-1', Tags: [] }],
    ['AWS::EC2::RouteTable', { VpcId: 'vpc-1', Tags: [] }],
    ['AWS::ElasticLoadBalancingV2::TargetGroup', { VpcId: 'vpc-1', Port: 80, HealthCheckPath: '/a' }],
    ['AWS::KMS::Key', { Description: 'd', PendingWindowInDays: 7, KeyPolicy: {} }],
    ['AWS::SecretsManager::Secret', { Description: 'd', GenerateSecretString: {} }],
    ['AWS::Lambda::EventSourceMapping', { FunctionName: 'f', EventSourceArn: 'arn', BatchSize: 5 }],
    ['AWS::IAM::Role', { Description: 'd', AssumeRolePolicyDocument: {} }],
    ['AWS::IAM::ManagedPolicy', { PolicyDocument: {} }],
    ['AWS::SQS::Queue', { VisibilityTimeout: 30 }],
    ['AWS::SSM::Parameter', { Type: 'String', Value: 'v' }],
    // Batch 2 of go-to-k/cdkd#6454.
    ['AWS::EC2::VPC', { CidrBlock: '10.0.0.0/24', Tags: [] }],
    ['AWS::EC2::InternetGateway', { Tags: [] }],
    ['AWS::EC2::NetworkAcl', { VpcId: 'vpc-1', Tags: [] }],
    ['AWS::IAM::User', { Tags: [] }],
    ['AWS::IAM::Group', { Path: '/a/' }],
    ['AWS::IAM::InstanceProfile', { Roles: ['r'] }],
    ['AWS::StepFunctions::StateMachine', { RoleArn: 'arn', DefinitionString: '{}' }],
    ['AWS::Lambda::Url', { TargetFunctionArn: 'arn', AuthType: 'AWS_IAM', Cors: { MaxAge: 100 } }],
    ['AWS::Cognito::UserPool', { UserPoolTags: { k: 'v' } }],
    ['AWS::CloudFront::OriginAccessControl', { OriginAccessControlConfig: { Name: 'n' } }],
    ['AWS::KMS::Alias', { AliasName: 'alias/a', TargetKeyId: 'k' }],
    // Batch 3 of go-to-k/cdkd#6454.
    ['AWS::CloudFront::CloudFrontOriginAccessIdentity', { CloudFrontOriginAccessIdentityConfig: { Comment: 'c' } }],
    ['AWS::ServiceDiscovery::HttpNamespace', { Name: 'n', Description: 'd' }],
    ['AWS::Glue::Database', { CatalogId: '123456789012', DatabaseInput: { Name: 'd', Description: 'd' } }],
    ['AWS::Glue::Job', { Role: 'arn', Description: 'd', Command: { Name: 'pythonshell' } }],
    ['AWS::ECR::Repository', { ImageTagMutability: 'MUTABLE' }],
    // Batch 4 of go-to-k/cdkd#6454.
    ['AWS::Events::EventBus', { Name: 'b', Description: 'd' }],
    ['AWS::ServiceDiscovery::PrivateDnsNamespace', { Name: 'n.internal', Vpc: 'vpc-1', Description: 'd' }],
    ['AWS::Glue::Workflow', { Name: 'w', Description: 'd' }],
    ['AWS::Glue::Crawler', { Role: 'arn', DatabaseName: 'd', Description: 'd', Targets: {} }],
    ['AWS::ElasticLoadBalancingV2::LoadBalancer', { Scheme: 'internal', Subnets: ['subnet-1'] }],
    // Batch 5 of go-to-k/cdkd#6454.
    ['AWS::ServiceDiscovery::Service', { Name: 's', NamespaceId: 'ns-1', Description: 'd' }],
    // Batch 6 (go-to-k/cdkd#6490).
    [
      'AWS::S3Tables::TableBucket',
      { TableBucketName: 'b', UnreferencedFileRemoval: { Status: 'Enabled', UnreferencedDays: 5 } },
    ],
    [
      'AWS::BedrockAgentCore::Runtime',
      {
        AgentRuntimeName: 'r',
        Description: 'd',
        RoleArn: 'arn',
        AgentRuntimeArtifact: {},
        NetworkConfiguration: { NetworkMode: 'PUBLIC' },
      },
    ],
    [
      'AWS::BedrockAgentCore::Evaluator',
      { EvaluatorName: 'e', Description: 'd', Level: 'TRACE', EvaluatorConfig: {} },
    ],
    // Batch 7 (go-to-k/cdkd#6490).
    [
      'AWS::ApiGateway::Authorizer',
      { RestApiId: 'a', Name: 'n', Type: 'TOKEN', AuthorizerUri: 'arn', AuthorizerResultTtlInSeconds: 300 },
    ],
    ['AWS::ApiGateway::Stage', { RestApiId: 'a', StageName: 's', DeploymentId: 'd', Description: 'd' }],
    [
      'AWS::ApiGateway::Method',
      { RestApiId: 'a', ResourceId: 'r', HttpMethod: 'GET', AuthorizationType: 'NONE', OperationName: 'o' },
    ],
    // Batch 8 (go-to-k/cdkd#6490).
    ['AWS::ApiGatewayV2::Stage', { ApiId: 'a', StageName: 's', Description: 'd' }],
    [
      'AWS::ApiGatewayV2::Integration',
      { ApiId: 'a', IntegrationType: 'HTTP_PROXY', IntegrationMethod: 'GET', IntegrationUri: 'https://e', Description: 'd' },
    ],
    ['AWS::ApiGatewayV2::Route', { ApiId: 'a', RouteKey: 'GET /r', Target: 'integrations/i', OperationName: 'o' }],
    [
      'AWS::ApiGatewayV2::Authorizer',
      { ApiId: 'a', Name: 'n', AuthorizerType: 'REQUEST', AuthorizerUri: 'arn', AuthorizerResultTtlInSeconds: 300 },
    ],
    ['AWS::AppSync::GraphQLApi', { Name: 'n', AuthenticationType: 'API_KEY', XrayEnabled: true }],
    ['AWS::S3Vectors::VectorBucket', { VectorBucketName: 'n', Tags: [{ Key: 'k', Value: 'v' }] }],
    // Batch 11 (go-to-k/cdkd#6490).
    [
      'AWS::CloudFront::Distribution',
      { DistributionConfig: { Enabled: false, Comment: 'c', Origins: [], DefaultCacheBehavior: {} } },
    ],
    [
      'AWS::RDS::DBProxy',
      {
        DBProxyName: 'p',
        EngineFamily: 'MYSQL',
        Auth: [{ AuthScheme: 'SECRETS', SecretArn: 'arn' }],
        RoleArn: 'arn',
        VpcSubnetIds: ['subnet-1'],
        IdleClientTimeout: 1800,
      },
    ],
    [
      'AWS::RDS::DBProxyEndpoint',
      { DBProxyEndpointName: 'e', DBProxyName: 'p', VpcSubnetIds: ['subnet-1'], VpcSecurityGroupIds: ['sg-1'] },
    ],
    // Batch 12 (go-to-k/cdkd#6588).
    ['AWS::Events::Archive', { ArchiveName: 'a', SourceArn: 'arn', Description: 'd', RetentionDays: 1 }],
    [
      'AWS::Logs::DeliverySource',
      { Name: 's', ResourceArn: 'arn', LogType: 'INFO_LOGS', Tags: [{ Key: 'k', Value: 'v' }] },
    ],
    ['AWS::Logs::DeliveryDestination', { Name: 'd', DestinationResourceArn: 'arn', Tags: [{ Key: 'k', Value: 'v' }] }],
    [
      'AWS::Logs::Delivery',
      { DeliverySourceName: 's', DeliveryDestinationArn: 'arn', Tags: [{ Key: 'k', Value: 'v' }] },
    ],
    // go-to-k/cdkd#8052, as ssm-document-replace's DocRequires declares it.
    [
      'AWS::SSM::Document',
      { DocumentType: 'Command', Content: {}, Requires: [{ Name: 'd' }], Tags: [{ Key: 'k', Value: 'v' }] },
    ],
    // go-to-k/cdkd#6943, as the reroute fixture declares it.
    [
      'AWS::EC2::VPCEndpoint',
      {
        VpcId: 'vpc-1',
        VpcEndpointType: 'Interface',
        ServiceName: 'com.amazonaws.us-east-1.sts',
        SubnetIds: ['subnet-1'],
        SecurityGroupIds: ['sg-1'],
        PrivateDnsEnabled: false,
      },
    ],
  ])(
    'a cc-api %s returns to its SDK provider on a mutating deploy, and a pin declines it (issues #5641, #5654, #6454)',
    (resourceType, properties) => {
      const registry = new ProviderRegistry();
      registerAllProviders(registry, providerClasses);
      const route = {
        resourceType,
        properties,
        previousProperties: properties,
        provisionedBy: 'cc-api' as const,
      };
      expect(STICKY_CC_MIGRATION_EXEMPT.get(resourceType)?.mode).toBe('sdk-coverage');
      const flipped = registry.getProviderFor(route);
      expect(flipped.provisionedBy).toBe('sdk');
      expect(flipped.sdkMigration).toBe(true);
      expect(registry.getProviderFor({ ...route, forceCcApi: true }).provisionedBy).toBe('cc-api');
    },
  );

  it('every entry names an integ fixture that has actually RUN', () => {
    const ran = ledgerTestNames();
    for (const [type, e] of entries()) {
      expect(
        ran.has(e.integFixture),
        `${type} names integ fixture "${e.integFixture}", which has no row in ` +
          `docs/_generated/integ-last-run.tsv. Existing is not running: this is the assertion ` +
          `that stops an entry naming a fixture that never ran against real AWS.`,
      ).toBe(true);
    }
  });
});
