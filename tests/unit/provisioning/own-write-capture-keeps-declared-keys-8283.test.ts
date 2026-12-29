/**
 * go-to-k/cdkd#8283: the capture right after cdkd's own write
 * (`ReadCurrentStateContext.afterOwnWrite`) must report every declared readback
 * key (`getDriftReadbackKeys`) the same read reports off that path. A key the
 * capture drops reads as "unset at capture", so drift compares a later read
 * against nothing it saw and `drift --revert` resets a value cdkd never
 * recorded (the IAM user and EC2 network `Tags` this issue fixed).
 *
 * Every registered SDK type is read three times (plain, post-write, and
 * post-write with the notes a write leaves) against the same AWS, generated
 * from each SDK command's output schema (`own-write-capture-8283-harness.ts`),
 * with a template that declares nothing but identity. Every type whose read
 * branches on `afterOwnWrite` must reach ALL its declared keys, so no branch
 * is left untested; {@link BRANCH_FILES} pins those files, so a new branch
 * cannot land unmapped.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import { compareOwnWriteRead, type TypeOutcome } from './own-write-capture-8283-harness.js';

const REPO = join(import.meta.dirname, '..', '..', '..');

// A provider with its own client (Glue's tag ARN) reads the region from here.
process.env['AWS_REGION'] = 'us-east-1';
setAwsClients(new AwsClients({ region: 'us-east-1' }));
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const EC2_TAGGED = [
  'AWS::EC2::VPC',
  'AWS::EC2::Subnet',
  'AWS::EC2::InternetGateway',
  'AWS::EC2::NatGateway',
  'AWS::EC2::RouteTable',
  'AWS::EC2::NetworkAcl',
  'AWS::EC2::EIP',
  'AWS::EC2::SecurityGroup',
];

/** Each provider source file whose code branches on `afterOwnWrite`, and the types it reads. */
const BRANCH_FILES: Readonly<Record<string, readonly string[]>> = {
  // Both keep back a "not read" note after an own write, whose read shapes no key by it.
  'src/provisioning/cloud-control/ec2-instance-read.ts': ['AWS::EC2::Instance'],
  'src/provisioning/cloud-control/read.ts': ['AWS::VpcLattice::TargetGroup'],
  'src/provisioning/providers/apigateway-provider.ts': ['AWS::ApiGateway::RestApi'],
  'src/provisioning/providers/cloudwatch-anomaly-detector-provider.ts': [
    'AWS::CloudWatch::AnomalyDetector',
  ],
  'src/provisioning/providers/codebuild/read-state.ts': ['AWS::CodeBuild::Project'],
  // go-to-k/cdkd#9094: a pending value replaces the live one. `AWS::RDS::DBInstance` reads through it
  // too; the generated response does not reach every key it declares, so
  // `rds-late-applied-read-9094.test.ts` covers it.
  'src/provisioning/providers/db-transition.ts': [
    'AWS::RDS::DBCluster',
    'AWS::DocDB::DBInstance',
    'AWS::DocDB::DBCluster',
    'AWS::Neptune::DBInstance',
    'AWS::Neptune::DBCluster',
  ],
  'src/provisioning/providers/dynamodb-globaltable/read-support.ts': ['AWS::DynamoDB::GlobalTable'],
  'src/provisioning/providers/dynamodb-globaltable/read.ts': ['AWS::DynamoDB::GlobalTable'],
  // Shapes members of `Replicas`; its failed-read branch: drift-globaltable-replica-members-9661.
  'src/provisioning/providers/dynamodb-globaltable/replica-declared-members.ts': [
    'AWS::DynamoDB::GlobalTable',
  ],
  // Shapes a member of `Replicas`; its failed-read branch: dynamodb-globaltable-index-readback-9238.
  'src/provisioning/providers/dynamodb-globaltable/replica-index-insights.ts': [
    'AWS::DynamoDB::GlobalTable',
  ],
  // Shapes a member of `Replicas` too: dynamodb-globaltable-replica-read-limits-9263.
  'src/provisioning/providers/dynamodb-globaltable/replica-read-limits.ts': [
    'AWS::DynamoDB::GlobalTable',
  ],
  'src/provisioning/providers/dynamodb-table/read-current-state.ts': ['AWS::DynamoDB::Table'],
  // Its other branch (the not-found re-read count) shapes no key.
  'src/provisioning/providers/ec2/drift.ts': EC2_TAGGED,
  'src/provisioning/providers/ec2/read-state.ts': [
    ...EC2_TAGGED,
    'AWS::EC2::SecurityGroupIngress',
  ],
  'src/provisioning/providers/ec2/sg-rule-by-id.ts': [
    'AWS::EC2::SecurityGroup',
    'AWS::EC2::SecurityGroupIngress',
  ],
  'src/provisioning/providers/ecr/read-state.ts': ['AWS::ECR::Repository'],
  // go-to-k/cdkd#8554: an undeclared revision member is read on drift only, never after an own write.
  'src/provisioning/providers/ecs/service-readback.ts': ['AWS::ECS::Service'],
  'src/provisioning/providers/efs/read-state.ts': ['AWS::EFS::FileSystem'],
  // go-to-k/cdkd#8554: an undeclared policy is read on drift only, never after an own write.
  'src/provisioning/providers/emr-cluster/read-state.ts': ['AWS::EMR::Cluster'],
  'src/provisioning/providers/eventbridge-bus-provider.ts': ['AWS::Events::EventBus'],
  'src/provisioning/providers/glue/job-fill-in.ts': ['AWS::Glue::Job'],
  'src/provisioning/providers/iam-instance-profile-provider.ts': ['AWS::IAM::InstanceProfile'],
  'src/provisioning/providers/iam-managed-policy/read-state.ts': ['AWS::IAM::ManagedPolicy'],
  'src/provisioning/providers/iam-policy/read-state.ts': ['AWS::IAM::Policy'],
  'src/provisioning/providers/iam-role/read-state.ts': ['AWS::IAM::Role'],
  'src/provisioning/providers/iam-user-group/read-state.ts': [
    'AWS::IAM::User',
    'AWS::IAM::Group',
    'AWS::IAM::UserToGroupAddition',
  ],
  'src/provisioning/providers/kms/read-state.ts': ['AWS::KMS::Key'],
  'src/provisioning/providers/lambda-permission-provider.ts': ['AWS::Lambda::Permission'],
  'src/provisioning/providers/logs-delivery-destination-provider.ts': [
    'AWS::Logs::DeliveryDestination',
  ],
  'src/provisioning/providers/logs-loggroup/read-state.ts': ['AWS::Logs::LogGroup'],
  'src/provisioning/providers/logs-loggroup/resource-policy.ts': ['AWS::Logs::LogGroup'],
  'src/provisioning/providers/s3-bucket-policy-own-write.ts': ['AWS::S3::BucketPolicy'],
  'src/provisioning/providers/s3-bucket-policy-provider.ts': ['AWS::S3::BucketPolicy'],
  'src/provisioning/providers/s3-bucket/read-state.ts': ['AWS::S3::Bucket'],
  'src/provisioning/providers/s3-vectors/logging.ts': ['AWS::S3Vectors::VectorBucket'],
  'src/provisioning/providers/secretsmanager-secret/read-state.ts': [
    'AWS::SecretsManager::Secret',
  ],
  'src/provisioning/providers/sns-subscription-provider.ts': ['AWS::SNS::Subscription'],
  'src/provisioning/providers/sns-topic-policy-provider.ts': ['AWS::SNS::TopicPolicy'],
  'src/provisioning/providers/sqs-queue-policy-provider.ts': ['AWS::SQS::QueuePolicy'],
  // Takes members out of a key's list; the key itself stays.
  'src/provisioning/sibling-owned-members/redacted-siblings.ts': ['AWS::EC2::SecurityGroup'],
};

/**
 * Keys an own write's read leaves out by design. A log group policy: this route never writes one, so
 * the read costs a deploy no call unless the baseline holds it; drift compares the absent key and
 * reports a policy added outside cdkd (`logs-loggroup-resource-policy-9161.test.ts`).
 */
const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  'AWS::Logs::LogGroup': ['ResourcePolicyDocument'],
};

/**
 * Types whose plain read reaches none of its declared keys against the
 * generated responses (a physical id it cannot parse, a parent it walks, a
 * read it skips without a template). Pinned so a type that reads today
 * cannot silently stop reading; none of them branches on `afterOwnWrite`.
 * Remove a type once a scenario reaches it.
 */
const NOT_READ: readonly string[] = [
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::Method',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGatewayV2::Authorizer',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Stage',
  'AWS::AppConfig::Environment',
  'AWS::AppSync::ApiKey',
  'AWS::AppSync::DataSource',
  'AWS::AppSync::Resolver',
  'AWS::EC2::NetworkAclEntry',
  'AWS::EC2::Route',
  'AWS::EC2::SubnetNetworkAclAssociation',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::TransitGatewayMeteringPolicy',
  'AWS::EC2::VPCEndpoint',
  'AWS::EC2::VPCGatewayAttachment',
  'AWS::EMR::InstanceFleetConfig',
  'AWS::EMR::InstanceGroupConfig',
  'AWS::FraudDetector::Detector',
  'AWS::Glue::Table',
  'AWS::KMS::Alias',
  'AWS::LakeFormation::DataLakeSettings',
  'AWS::Lambda::WebFunctionEndpoint',
  'AWS::Lambda::WebFunctionRevision',
  'AWS::Lightsail::Alarm',
  'AWS::RDS::DBProxyTargetGroup',
  'AWS::Route53::RecordSet',
  'AWS::S3Tables::Table',
  'AWS::WAFv2::WebACL',
];

/**
 * Declared keys the generated responses reach across every type (branching or
 * not). Raise it when a scenario reaches more; it never goes down.
 */
const REACHED_FLOOR = 1054;

/** Provisioning source files whose code (not a comment) names `afterOwnWrite`. */
function branchFiles(): string[] {
  const root = join(REPO, 'src', 'provisioning');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts')) {
        const code = readFileSync(path, 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
        if (code.some((line) => line.includes('afterOwnWrite'))) {
          files.push(relative(REPO, path).split('\\').join('/'));
        }
      }
    }
  };
  walk(root);
  return files.sort();
}

const outcomes: TypeOutcome[] = [];
for (const [type, provider] of [...registry.providers].sort(([a], [b]) => a.localeCompare(b))) {
  if ((provider.getDriftReadbackKeys?.(type) ?? []).length === 0) continue;
  if (provider.readCurrentState === undefined) continue;
  outcomes.push(await compareOwnWriteRead(provider as never, type));
}
const byType = new Map(outcomes.map((o) => [o.type, o]));

describe('the post-write capture keeps every declared readback key (#8283)', () => {
  it('drives every SDK type that declares readback keys', () => {
    expect(outcomes.length).toBeGreaterThanOrEqual(140);
  });

  it.each(outcomes.map((o) => [o.type, o] as const))(
    '%s: no declared key is dropped on the own-write read',
    (type, outcome) => {
      expect(outcome.dropped).toEqual(LEFT_OUT[type] ?? []);
    }
  );

  it('every provider file branching on afterOwnWrite is mapped', () => {
    expect(branchFiles()).toEqual(Object.keys(BRANCH_FILES).sort());
    // It reads every provider file, which a loaded machine does slowly.
  }, 60_000);

  it.each([...new Set(Object.values(BRANCH_FILES).flat())].sort())(
    '%s (branches on afterOwnWrite): every declared key is reached',
    (type) => {
      const outcome = byType.get(type);
      if (outcome === undefined) {
        // Nothing to drop: the type declares no readback keys.
        expect(registry.getProvider(type).getDriftReadbackKeys?.(type) ?? []).toEqual([]);
        return;
      }
      expect(outcome.unreached, outcome.plain).toEqual([]);
      // Each scenario (a template variant, a rule source) reads something.
      expect(outcome.idleScenarios).toBe(0);
    }
  );

  it('the types read nothing from are exactly the pinned ones', () => {
    expect(outcomes.filter((o) => o.reached.length === 0).map((o) => o.type)).toEqual(NOT_READ);
  });

  it(`the generated responses reach at least ${REACHED_FLOOR} declared keys`, () => {
    expect(outcomes.reduce((n, o) => n + o.reached.length, 0)).toBeGreaterThanOrEqual(
      REACHED_FLOOR
    );
  });
});
