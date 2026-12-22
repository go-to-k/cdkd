import { readdirSync, readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import {
  isVerbatimStatementPath,
  isOmittedVersionDefault,
  verbatimEchoDriftKeys,
} from '../../../src/analyzer/drift-verbatim-paths.js';

/**
 * go-to-k/cdkd#6624: the resource policies measured by the
 * `drift-verbatim-readback` integ fixture. Each service returns the submitted
 * document with no key of its own; S3, SQS, SNS, KMS, Secrets Manager and
 * IAM's role trust policy return a single-OBJECT `Statement` as a one-element
 * list, which the comparator reads as the same value. The readbacks below are
 * the measured ones (us-east-1), account id replaced.
 */

const ROOT = { AWS: 'arn:aws:iam::123456789012:root' };
const doc = (statement: unknown): Record<string, unknown> => ({
  Version: '2012-10-17',
  Statement: statement,
});
const S3_DENY = {
  Effect: 'Deny',
  Principal: ROOT,
  Action: 's3:PutObjectLegalHold',
  Resource: 'arn:aws:s3:::cdkd-dvr-123456789012-us-east-1/*',
};
const CONDITION = { Bool: { 'aws:SecureTransport': 'false' } };

describe('verbatimEchoDriftKeys (go-to-k/cdkd#6624)', () => {
  it.each([
    ['AWS::IAM::RolePolicy', 'PolicyDocument'],
    ['AWS::IAM::UserPolicy', 'PolicyDocument'],
    ['AWS::IAM::GroupPolicy', 'PolicyDocument'],
    ['AWS::S3::BucketPolicy', 'PolicyDocument'],
    ['AWS::SQS::QueuePolicy', 'PolicyDocument'],
    ['AWS::SNS::TopicPolicy', 'PolicyDocument'],
    ['AWS::KMS::Key', 'KeyPolicy'],
    ['AWS::SecretsManager::ResourcePolicy', 'ResourcePolicy'],
    ['AWS::ECR::Repository', 'RepositoryPolicyText'],
    ['AWS::EFS::FileSystem', 'FileSystemPolicy'],
    ['AWS::Events::EventBus', 'Policy'],
    ['AWS::EC2::VPCEndpoint', 'PolicyDocument'],
    ['AWS::Logs::LogGroup', 'ResourcePolicyDocument'],
    ['AWS::OpenSearchService::Domain', 'AccessPolicies'],
  ])('lists %s %s, measured to add no key', (type, key) => {
    expect(verbatimEchoDriftKeys(type)).toEqual([key]);
  });

  it.each([
    [
      'AWS::DynamoDB::Table',
      [
        'ResourcePolicy',
        'ResourcePolicy.PolicyDocument',
        'StreamSpecification.ResourcePolicy.PolicyDocument',
      ],
    ],
    [
      'AWS::Logs::DeliveryDestination',
      ['DeliveryDestinationPolicy', 'DeliveryDestinationPolicy.DeliveryDestinationPolicy'],
    ],
  ])('lists the documents %s nests', (type, paths) => {
    expect(verbatimEchoDriftKeys(type)).toEqual(paths);
  });

  it.each([
    ['AWS::ECR::Repository', 'RepositoryPolicyText', (d: unknown) => d],
    ['AWS::DynamoDB::Table', 'ResourcePolicy', (d: unknown) => ({ PolicyDocument: d })],
    [
      'AWS::DynamoDB::Table',
      'StreamSpecification',
      (d: unknown) => ({ StreamViewType: 'KEYS_ONLY', ResourcePolicy: { PolicyDocument: d } }),
    ],
    [
      'AWS::Logs::DeliveryDestination',
      'DeliveryDestinationPolicy',
      (d: unknown) => ({ DeliveryDestinationName: 'n', DeliveryDestinationPolicy: d }),
    ],
  ])('compares the whole document of %s against the template', (type, key, hold) => {
    const drift = (live: Record<string, unknown>) =>
      calculateResourceDrift(
        { [key]: hold(doc(S3_DENY)) },
        { [key]: hold({ Version: '2008-10-17', ...live }) },
        { unionWalkPaths: verbatimEchoDriftKeys(type) }
      ).map((d) => d.path.split('.').at(-1));
    expect(drift(doc([S3_DENY]))).toEqual([]);
    expect(drift(doc([{ ...S3_DENY, Condition: CONDITION }]))).toEqual(['Statement']);
    expect(drift({ ...doc([S3_DENY]), Id: 'added' })).toEqual(['Id']);
  });

  it('sorts every policy-named property of a known type into listed or not an echoed document', () => {
    // Either not an IAM policy document, or one whose readback is respelled or compared elsewhere.
    const NOT_LISTED = new Set([
      'AWS::ApiGateway::RestApi.Policy',
      'AWS::AutoScaling::AutoScalingGroup.AvailabilityZoneImpairmentPolicy',
      'AWS::AutoScaling::AutoScalingGroup.InstanceLifecyclePolicy',
      'AWS::AutoScaling::AutoScalingGroup.InstanceMaintenancePolicy',
      'AWS::AutoScaling::AutoScalingGroup.MixedInstancesPolicy',
      'AWS::AutoScaling::AutoScalingGroup.TerminationPolicies',
      'AWS::CloudFormation::Stack.StackPolicyBody',
      'AWS::Cognito::UserPool.Policies',
      'AWS::DLM::LifecyclePolicy.PolicyDetails',
      'AWS::ECR::Repository.LifecyclePolicy',
      'AWS::EFS::FileSystem.BackupPolicy',
      'AWS::EFS::FileSystem.LifecyclePolicies',
      'AWS::EMR::Cluster.AutoTerminationPolicy',
      'AWS::EMR::Cluster.ManagedScalingPolicy',
      'AWS::EMR::InstanceGroupConfig.AutoScalingPolicy',
      'AWS::ElasticLoadBalancingV2::Listener.AlpnPolicy',
      'AWS::GameLift::GameServerGroup.AutoScalingPolicy',
      'AWS::Glue::Crawler.RecrawlPolicy',
      'AWS::Glue::Crawler.SchemaChangePolicy',
      'AWS::IAM::Group.ManagedPolicyArns',
      'AWS::IAM::Group.Policies',
      'AWS::IAM::Role.ManagedPolicyArns',
      'AWS::IAM::Role.Policies',
      'AWS::IAM::User.ManagedPolicyArns',
      'AWS::IAM::User.Policies',
      'AWS::Logs::LogGroup.DataProtectionPolicy',
      'AWS::Logs::LogGroup.FieldIndexPolicies',
      'AWS::SNS::Subscription.DeliveryPolicy',
      'AWS::SNS::Subscription.FilterPolicy',
      'AWS::SNS::Subscription.RedrivePolicy',
      'AWS::SNS::Subscription.ReplayPolicy',
      'AWS::SNS::Topic.ArchivePolicy',
      'AWS::SNS::Topic.DataProtectionPolicy',
      'AWS::SQS::Queue.RedriveAllowPolicy',
      'AWS::SQS::Queue.RedrivePolicy',
      // Nested, by definition: held in a list, which compares whole, or no IAM policy document.
      'AWS::CodeBuild::Project#ProjectTriggers.PullRequestBuildPolicy',
      'AWS::Cognito::UserPool#Policies.PasswordPolicy',
      'AWS::Cognito::UserPool#Policies.SignInPolicy',
      'AWS::DynamoDB::GlobalTable#CapacityAutoScalingSettings.TargetTrackingScalingPolicyConfiguration',
      'AWS::DynamoDB::GlobalTable#ReplicaSpecification.ResourcePolicy',
      'AWS::DynamoDB::GlobalTable#ReplicaStreamSpecification.ResourcePolicy',
      'AWS::DynamoDB::GlobalTable#ResourcePolicy.PolicyDocument',
      'AWS::ECS::TaskDefinition#ContainerDefinition.RestartPolicy',
      'AWS::EMR::Cluster#InstanceGroupConfig.AutoScalingPolicy',
      'AWS::EMR::Cluster#ScalingAction.SimpleScalingPolicyConfiguration',
      'AWS::EMR::InstanceGroupConfig#ScalingAction.SimpleScalingPolicyConfiguration',
      'AWS::Events::Rule#Target.RetryPolicy',
      'AWS::IAM::Group#Policy.PolicyDocument',
      'AWS::IAM::Role#Policy.PolicyDocument',
      'AWS::IAM::User#Policy.PolicyDocument',
      'AWS::Scheduler::Schedule#Target.RetryPolicy',
    ]);
    const dir = new URL('../../fixtures/cfn-schemas/', import.meta.url);
    const unsorted: string[] = [];
    const named = new Set<string>();
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
      const schema = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as {
        resourceType: string;
        definitionShapes?: Record<string, Record<string, string>>;
      };
      const listed = verbatimEchoDriftKeys(schema.resourceType);
      for (const [definition, members] of Object.entries(schema.definitionShapes ?? {})) {
        const top = definition === '#top';
        for (const [key, shape] of Object.entries(members)) {
          if (shape === 'scalar' || !/Polic(y|ies)/.test(key)) continue;
          const name = `${schema.resourceType}${top ? '' : `#${definition}`}.${key}`;
          named.add(name);
          const isListed = top
            ? listed.includes(key)
            : listed.some((path) => path.split('.').slice(1).includes(key));
          if (!NOT_LISTED.has(name) && !isListed) unsorted.push(name);
        }
      }
    }
    expect(unsorted).toEqual([]);
    expect([...NOT_LISTED].filter((name) => !named.has(name))).toEqual([]);
  });
});

describe('isVerbatimStatementPath', () => {
  it('matches only `<key>.Statement` of a listed key', () => {
    expect(isVerbatimStatementPath('PolicyDocument.Statement', ['PolicyDocument'])).toBe(true);
    expect(isVerbatimStatementPath('PolicyDocument', ['PolicyDocument'])).toBe(false);
    expect(isVerbatimStatementPath('PolicyDocument.Statement.Condition', ['PolicyDocument'])).toBe(
      false
    );
    expect(isVerbatimStatementPath('Other.Statement', ['PolicyDocument'])).toBe(false);
    expect(isVerbatimStatementPath('PolicyDocument.Statement', [])).toBe(false);
  });
});

describe('calculateResourceDrift: a Statement object against its one-element list', () => {
  const paths = ['PolicyDocument'];

  it('is clean for the measured S3 readback of an object-form Statement', () => {
    expect(
      calculateResourceDrift(
        { Bucket: 'b', PolicyDocument: doc(S3_DENY) },
        { Bucket: 'b', PolicyDocument: doc([S3_DENY]) },
        { unionWalkPaths: paths }
      )
    ).toEqual([]);
  });

  it('is clean in the other direction too (list template, object readback)', () => {
    expect(
      calculateResourceDrift(
        { PolicyDocument: doc([S3_DENY]) },
        { PolicyDocument: doc(S3_DENY) },
        { unionWalkPaths: paths }
      )
    ).toEqual([]);
  });

  it('without the listed key the same pair is drift (the pre-fix phantom)', () => {
    const drift = calculateResourceDrift(
      { PolicyDocument: doc(S3_DENY) },
      { PolicyDocument: doc([S3_DENY]) }
    );
    expect(drift.map((d) => d.path)).toEqual(['PolicyDocument.Statement']);
  });

  it('reports a Condition added inside the live one-element list, with the original values', () => {
    const live = [{ ...S3_DENY, Condition: CONDITION }];
    const drift = calculateResourceDrift(
      { PolicyDocument: doc(S3_DENY) },
      { PolicyDocument: doc(live) },
      { unionWalkPaths: paths }
    );
    expect(drift).toEqual([
      { path: 'PolicyDocument.Statement', stateValue: S3_DENY, awsValue: live },
    ]);
  });

  it('reports a second statement added beside the object (no fold past one element)', () => {
    const allow = { Effect: 'Allow', Principal: ROOT, Action: 's3:GetObject', Resource: '*' };
    const drift = calculateResourceDrift(
      { PolicyDocument: doc(S3_DENY) },
      { PolicyDocument: doc([S3_DENY, allow]) },
      { unionWalkPaths: paths }
    );
    expect(drift.map((d) => d.path)).toEqual(['PolicyDocument.Statement']);
  });

  it('reports a live empty list against the object (the statement removed)', () => {
    const drift = calculateResourceDrift(
      { PolicyDocument: doc(S3_DENY) },
      { PolicyDocument: doc([]) },
      { unionWalkPaths: paths }
    );
    expect(drift).toEqual([{ path: 'PolicyDocument.Statement', stateValue: S3_DENY, awsValue: [] }]);
  });

  it('does not fold a Statement nested below the document', () => {
    const drift = calculateResourceDrift(
      { PolicyDocument: { Nested: { Statement: S3_DENY } } },
      { PolicyDocument: { Nested: { Statement: [S3_DENY] } } },
      { unionWalkPaths: paths }
    );
    expect(drift.map((d) => d.path)).toEqual(['PolicyDocument.Nested.Statement']);
  });

  it('reads the measured Secrets Manager readback (keys reordered, list) as clean', () => {
    const submitted = {
      Effect: 'Deny',
      Principal: ROOT,
      Action: 'secretsmanager:RestoreSecret',
      Resource: '*',
    };
    const measured = {
      Action: 'secretsmanager:RestoreSecret',
      Resource: '*',
      Effect: 'Deny',
      Principal: ROOT,
    };
    expect(
      calculateResourceDrift(
        { SecretId: 's', ResourcePolicy: doc(submitted) },
        { Id: 'arn', SecretId: 's', ResourcePolicy: doc([measured]) },
        { unionWalkPaths: verbatimEchoDriftKeys('AWS::SecretsManager::ResourcePolicy') }
      )
    ).toEqual([]);
  });

  it('reads the measured IAM role trust readback (list) as clean', () => {
    const trust = {
      Effect: 'Allow',
      Principal: { Service: 'lambda.amazonaws.com' },
      Action: 'sts:AssumeRole',
    };
    expect(
      calculateResourceDrift(
        { AssumeRolePolicyDocument: doc(trust) },
        { AssumeRolePolicyDocument: doc([trust]), Path: '/', MaxSessionDuration: 3600 },
        { unionWalkPaths: verbatimEchoDriftKeys('AWS::IAM::Role') }
      )
    ).toEqual([]);
  });
});

describe('calculateResourceDrift: the default an omitted Version means', () => {
  const kms = verbatimEchoDriftKeys('AWS::KMS::Key');
  const s3 = verbatimEchoDriftKeys('AWS::S3::BucketPolicy');
  const allow = { Effect: 'Allow', Principal: ROOT, Action: 'kms:*', Resource: '*' };

  it('matches only 2008-10-17 at `<key>.Version` of a listed key', () => {
    expect(isOmittedVersionDefault('KeyPolicy.Version', '2008-10-17', kms)).toBe(true);
    expect(isOmittedVersionDefault('KeyPolicy.Version', '2012-10-17', kms)).toBe(false);
    expect(isOmittedVersionDefault('KeyPolicy.Statement.Version', '2008-10-17', kms)).toBe(false);
    expect(isOmittedVersionDefault('KeyPolicy.Version', '2008-10-17', [])).toBe(false);
  });

  // The measured readbacks: each of these services wrote 2008-10-17 into a
  // document submitted without a Version.
  it.each([
    ['AWS::S3::BucketPolicy', 'PolicyDocument'],
    ['AWS::SQS::QueuePolicy', 'PolicyDocument'],
    ['AWS::SNS::TopicPolicy', 'PolicyDocument'],
    ['AWS::KMS::Key', 'KeyPolicy'],
    ['AWS::SecretsManager::ResourcePolicy', 'ResourcePolicy'],
    ['AWS::IAM::Role', 'AssumeRolePolicyDocument'],
  ])('%s: a Version-less template against the measured 2008-10-17 fill is clean', (type, key) => {
    expect(
      calculateResourceDrift(
        { [key]: { Statement: S3_DENY } },
        { [key]: { Version: '2008-10-17', Statement: [S3_DENY] } },
        { unionWalkPaths: verbatimEchoDriftKeys(type) }
      )
    ).toEqual([]);
  });

  it('S3: a Version-less template against a live 2012-10-17 is drift (policy variables on)', () => {
    const drift = calculateResourceDrift(
      { PolicyDocument: { Statement: S3_DENY } },
      { PolicyDocument: { Version: '2012-10-17', Statement: [S3_DENY] } },
      { unionWalkPaths: s3 }
    );
    expect(drift.map((d) => d.path)).toEqual(['PolicyDocument.Version']);
  });

  it('IAM RolePolicy: a Version-less template against a live 2012-10-17 is drift', () => {
    const deny = { Effect: 'Deny', Action: 's3:PutObjectLegalHold', Resource: '*' };
    const drift = calculateResourceDrift(
      { PolicyDocument: { Statement: deny } },
      { PolicyDocument: { Version: '2012-10-17', Statement: deny } },
      { unionWalkPaths: verbatimEchoDriftKeys('AWS::IAM::RolePolicy') }
    );
    expect(drift.map((d) => d.path)).toEqual(['PolicyDocument.Version']);
  });

  it('on the observed baseline, still reports a live-only Version the capture lacked', () => {
    const drift = calculateResourceDrift(
      { KeyPolicy: { Statement: [allow] } },
      { KeyPolicy: { Version: '2008-10-17', Statement: [allow] } },
      { unionWalkPaths: kms, unionWalkObjects: true }
    );
    expect(drift.map((d) => d.path)).toEqual(['KeyPolicy.Version']);
  });

  it('still reports a declared Version that changed', () => {
    const drift = calculateResourceDrift(
      { KeyPolicy: { Version: '2012-10-17', Statement: allow } },
      { KeyPolicy: { Version: '2008-10-17', Statement: [allow] } },
      { unionWalkPaths: kms }
    );
    expect(drift.map((d) => d.path)).toEqual(['KeyPolicy.Version']);
  });

  it('still reports any other key only the live document holds', () => {
    const drift = calculateResourceDrift(
      { KeyPolicy: { Statement: allow } },
      { KeyPolicy: { Version: '2008-10-17', Id: 'added', Statement: [allow] } },
      { unionWalkPaths: kms }
    );
    expect(drift.map((d) => d.path)).toEqual(['KeyPolicy.Id']);
  });
});
