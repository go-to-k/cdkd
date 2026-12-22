import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * covers: AWS::S3::BucketPolicy
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::SNS::TopicPolicy
 * covers: AWS::KMS::Key
 * covers: AWS::KMS::Alias
 * covers: AWS::SecretsManager::ResourcePolicy
 * covers: AWS::ECR::Repository
 * covers: AWS::EFS::FileSystem
 * covers: AWS::Events::EventBus
 * covers: AWS::EC2::VPCEndpoint
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::DeliveryDestination
 * covers: AWS::DynamoDB::Table
 * covers: AWS::IAM::RolePolicy
 * covers: AWS::IAM::UserPolicy
 * covers: AWS::IAM::GroupPolicy
 * covers: AWS::IAM::Policy
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::User
 * covers: AWS::IAM::Group
 * covers: AWS::IAM::UserToGroupAddition
 */
export class DriftVerbatimReadbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const root = { AWS: `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:root` };
    // CloudWatch Logs refuses an ARN as a policy principal.
    const account = { AWS: cdk.Aws.ACCOUNT_ID };
    // Omit `Version` on purpose: if the service fills one in on its own, it shows here as phantom
    // drift.
    const doc = (statement: Record<string, unknown>) => ({ Statement: statement });

    const bucket = new s3.CfnBucket(this, 'ProbeBucket', {
      bucketName: `cdkd-dvr-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new s3.CfnBucketPolicy(this, 'ProbeBucketPolicy', {
      bucket: bucket.ref,
      policyDocument: doc({
        Effect: 'Deny',
        Principal: root,
        Action: 's3:PutObjectLegalHold',
        Resource: `${bucket.attrArn}/*`,
      }),
    });

    const queue = new sqs.CfnQueue(this, 'ProbeQueue', { queueName: 'cdkd-dvr-queue' });
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new sqs.CfnQueuePolicy(this, 'ProbeQueuePolicy', {
      queues: [queue.ref],
      policyDocument: doc({
        Effect: 'Deny',
        Principal: root,
        Action: 'sqs:PurgeQueue',
        Resource: queue.attrArn,
      }),
    });

    const topic = new sns.CfnTopic(this, 'ProbeTopic', { topicName: 'cdkd-dvr-topic' });
    new sns.CfnTopicPolicy(this, 'ProbeTopicPolicy', {
      topics: [topic.ref],
      policyDocument: doc({
        Effect: 'Deny',
        Principal: root,
        Action: 'sns:ListSubscriptionsByTopic',
        Resource: topic.ref,
      }),
    });

    // A key policy must keep the account's own access, so this is a root `Allow`, not a `Deny`.
    const key = new kms.CfnKey(this, 'ProbeKey', {
      pendingWindowInDays: 7,
      keyPolicy: doc({
        Effect: 'Allow',
        Principal: root,
        Action: 'kms:*',
        Resource: '*',
      }),
    });
    key.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // Deterministic name so verify.sh cleanup can find the key when no state record exists.
    new kms.CfnAlias(this, 'ProbeKeyAlias', {
      aliasName: 'alias/cdkd-dvr-key',
      targetKeyId: key.ref,
    });

    const secret = new secretsmanager.CfnSecret(this, 'ProbeSecret', {
      name: 'cdkd-dvr-secret',
      generateSecretString: { passwordLength: 16 },
    });
    secret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new secretsmanager.CfnResourcePolicy(this, 'ProbeSecretPolicy', {
      secretId: secret.ref,
      resourcePolicy: doc({
        Effect: 'Deny',
        Principal: root,
        Action: 'secretsmanager:RestoreSecret',
        Resource: '*',
      }),
    });

    const trust = doc({
      Effect: 'Allow',
      Principal: { Service: 'lambda.amazonaws.com' },
      Action: 'sts:AssumeRole',
    });
    const repo = new ecr.CfnRepository(this, 'ProbeRepo', {
      repositoryName: 'cdkd-dvr-repo',
      repositoryPolicyText: doc({ Effect: 'Deny', Principal: root, Action: 'ecr:BatchDeleteImage' }),
    });
    repo.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const fileSystem = new efs.CfnFileSystem(this, 'ProbeFileSystem', {
      fileSystemTags: [{ key: 'Name', value: 'cdkd-dvr-fs' }],
      fileSystemPolicy: doc({
        Effect: 'Deny',
        Principal: root,
        // No Resource: EFS adds the file system's own ARN.
        Action: 'elasticfilesystem:ClientRootAccess',
      }),
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // EventBridge refuses a policy without `Version` or `Sid`.
    new events.CfnEventBus(this, 'ProbeBus', {
      name: 'cdkd-dvr-bus',
      policy: {
        Version: '2012-10-17',
        Statement: {
          Sid: 'probe',
          Effect: 'Deny',
          Principal: root,
          Action: 'events:PutEvents',
          Resource: `arn:${cdk.Aws.PARTITION}:events:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:event-bus/cdkd-dvr-bus`,
        },
      },
    });

    const vpc = new ec2.CfnVPC(this, 'ProbeVpc', {
      cidrBlock: '10.91.0.0/24',
      tags: [{ key: 'Name', value: 'cdkd-dvr-vpc' }],
    });
    new ec2.CfnVPCEndpoint(this, 'ProbeEndpoint', {
      vpcId: vpc.ref,
      serviceName: `com.amazonaws.${cdk.Aws.REGION}.s3`,
      policyDocument: doc({
        Effect: 'Allow',
        Principal: root,
        Action: 's3:GetObject',
        Resource: 'arn:aws:s3:::cdkd-dvr-none/*',
      }),
    });

    const logGroupName = 'cdkd-dvr-logs';
    const logGroup = new logs.CfnLogGroup(this, 'ProbeLogGroup', {
      logGroupName,
      resourcePolicyDocument: doc({
        Effect: 'Deny',
        Principal: account,
        Action: 'logs:PutLogEvents',
        Resource: `arn:${cdk.Aws.PARTITION}:logs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:log-group:${logGroupName}:*`,
      }),
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const destinationName = 'cdkd-dvr-dest';
    new logs.CfnDeliveryDestination(this, 'ProbeDestination', {
      name: destinationName,
      destinationResourceArn: `arn:${cdk.Aws.PARTITION}:logs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:log-group:${logGroup.ref}`,
      deliveryDestinationPolicy: {
        deliveryDestinationName: destinationName,
        deliveryDestinationPolicy: doc({
          Effect: 'Deny',
          Principal: account,
          Action: 'logs:CreateDelivery',
          Resource: `arn:${cdk.Aws.PARTITION}:logs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:delivery-destination:${destinationName}`,
        }),
      },
    });

    const tableName = 'cdkd-dvr-table';
    const table = new dynamodb.CfnTable(this, 'ProbeTable', {
      tableName,
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: [{ attributeName: 'k', attributeType: 'S' }],
      keySchema: [{ attributeName: 'k', keyType: 'HASH' }],
      resourcePolicy: {
        policyDocument: doc({
          Effect: 'Deny',
          Principal: root,
          Action: 'dynamodb:DeleteItem',
          Resource: `arn:${cdk.Aws.PARTITION}:dynamodb:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:table/${tableName}`,
        }),
      },
      streamSpecification: {
        streamViewType: 'KEYS_ONLY',
        resourcePolicy: {
          policyDocument: doc({
            Effect: 'Deny',
            Principal: root,
            Action: 'dynamodb:GetRecords',
            Resource: '*',
          }),
        },
      },
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const siblingRole = new iam.CfnRole(this, 'SiblingRole', {
      roleName: 'cdkd-dvr-sibling-role',
      assumeRolePolicyDocument: trust,
    });
    const siblingUser = new iam.CfnUser(this, 'SiblingUser', { userName: 'cdkd-dvr-sibling-user' });
    const siblingGroup = new iam.CfnGroup(this, 'SiblingGroup', {
      groupName: 'cdkd-dvr-sibling-group',
    });
    const denyLegalHold = doc({
      Effect: 'Deny',
      Action: 's3:PutObjectLegalHold',
      Resource: '*',
    });
    new iam.CfnRolePolicy(this, 'ProbeRolePolicy', {
      roleName: siblingRole.ref,
      policyName: 'cdkd-dvr-role-policy',
      policyDocument: denyLegalHold,
    });
    new iam.CfnUserPolicy(this, 'ProbeUserPolicy', {
      userName: siblingUser.ref,
      policyName: 'cdkd-dvr-user-policy',
      policyDocument: denyLegalHold,
    });
    new iam.CfnGroupPolicy(this, 'ProbeGroupPolicy', {
      groupName: siblingGroup.ref,
      policyName: 'cdkd-dvr-group-policy',
      policyDocument: denyLegalHold,
    });
    new iam.CfnPolicy(this, 'ProbePolicy', {
      policyName: 'cdkd-dvr-policy',
      roles: [siblingRole.ref],
      users: [siblingUser.ref],
      groups: [siblingGroup.ref],
      policyDocument: denyLegalHold,
    });
    new iam.CfnManagedPolicy(this, 'ProbeManagedPolicy', {
      managedPolicyName: 'cdkd-dvr-managed-policy',
      roles: [siblingRole.ref],
      users: [siblingUser.ref],
      groups: [siblingGroup.ref],
      // IAM refuses a managed policy without `Version` (MalformedPolicyDocument).
      policyDocument: { Version: '2012-10-17', ...denyLegalHold },
    });
    new iam.CfnUserToGroupAddition(this, 'ProbeUserToGroupAddition', {
      groupName: siblingGroup.ref,
      users: [siblingUser.ref],
    });

    new iam.CfnRole(this, 'BareRole', {
      roleName: 'cdkd-dvr-bare-role',
      assumeRolePolicyDocument: trust,
    });
    new iam.CfnUser(this, 'BareUser', { userName: 'cdkd-dvr-bare-user' });
    new iam.CfnGroup(this, 'BareGroup', { groupName: 'cdkd-dvr-bare-group' });
  }
}
