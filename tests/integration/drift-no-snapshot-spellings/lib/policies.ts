import * as cdk from 'aws-cdk-lib';

type Statement = Record<string, unknown>;

/**
 * One policy per service, naming the account by its id and giving every value as a one-element
 * list: AWS stores the root ARN and plain strings. Only the services that require a `Version` get
 * one, with a `Sid` and a list of statements: elsewhere AWS fills in what it wants to.
 */
export function addPolicies(stack: cdk.Stack, name: string): void {
  const { account, region } = stack;
  const add = (id: string, type: string, properties: Record<string, unknown>): cdk.CfnResource =>
    new cdk.CfnResource(stack, id, { type: `AWS::${type}`, properties });
  const arn = (resource: cdk.CfnResource): string => resource.getAtt('Arn').toString();
  const statement = (action: string, resource?: string): Statement => ({
    Effect: 'Allow',
    Principal: { AWS: [account] },
    Action: [action],
    ...(resource !== undefined && { Resource: [resource] }),
    Condition: { StringEquals: { 'aws:PrincipalAccount': [account] } },
  });
  const policy = (action: string, resource?: string, more: Statement[] = []): object => ({
    Statement:
      more.length === 0 ? statement(action, resource) : [...more, statement(action, resource)],
  });
  const versioned = (action: string, resource: string): object => ({
    Version: '2012-10-17',
    Statement: [{ Sid: 'own', ...statement(action, resource) }],
  });
  const lower = name.toLowerCase();

  const bucket = add('PolicyBucket', 'S3::Bucket', {});
  add('PolicyBucketPolicy', 'S3::BucketPolicy', {
    Bucket: bucket.ref,
    PolicyDocument: policy('s3:GetObject', `${arn(bucket)}/*`),
  });
  const accessPoint = 'cdkd-drift-no-snapshot';
  add('PolicyAccessPoint', 'S3::AccessPoint', {
    Bucket: bucket.ref,
    Name: accessPoint,
    Policy: policy(
      's3:GetObject',
      `arn:aws:s3:${region}:${account}:accesspoint/${accessPoint}/object/*`
    ),
  });
  const tables = add('PolicyTables', 'S3Tables::TableBucket', { TableBucketName: lower });
  add('PolicyTablesPolicy', 'S3Tables::TableBucketPolicy', {
    TableBucketARN: tables.ref,
    ResourcePolicy: policy('s3tables:GetTable', `${tables.ref}/*`),
  });
  const vectors = add('PolicyVectors', 'S3Vectors::VectorBucket', { VectorBucketName: lower });
  add('PolicyVectorsPolicy', 'S3Vectors::VectorBucketPolicy', {
    VectorBucketArn: vectors.ref,
    Policy: policy('s3vectors:GetVectorBucket', vectors.ref),
  });
  if (region === 'us-east-1') {
    const directory = add('PolicyDirectory', 'S3Express::DirectoryBucket', {
      BucketName: `cdkd-9600-${account}--use1-az4--x-s3`,
      DataRedundancy: 'SingleAvailabilityZone',
      LocationName: 'use1-az4',
    });
    add('PolicyDirectoryPolicy', 'S3Express::BucketPolicy', {
      Bucket: directory.ref,
      PolicyDocument: policy('s3express:CreateSession', arn(directory)),
    });
  }

  const queue = add('PolicyQueue', 'SQS::Queue', {});
  add('PolicyQueuePolicy', 'SQS::QueuePolicy', {
    Queues: [queue.ref],
    PolicyDocument: policy('sqs:SendMessage', arn(queue)),
  });
  const topic = add('PolicyTopic', 'SNS::Topic', {});
  add('PolicyTopicPolicy', 'SNS::TopicPolicy', {
    Topics: [topic.ref],
    PolicyDocument: policy('sns:Publish', topic.ref),
  });
  const stream = add('PolicyStream', 'Kinesis::Stream', { ShardCount: 1 });
  add('PolicyStreamPolicy', 'Kinesis::ResourcePolicy', {
    ResourceArn: arn(stream),
    ResourcePolicy: versioned('kinesis:DescribeStreamSummary', arn(stream)),
  });
  add('PolicyBus', 'Events::EventBus', {
    Name: name,
    Policy: versioned('events:PutEvents', `arn:aws:events:${region}:${account}:event-bus/${name}`),
  });
  const registry = add('PolicyRegistry', 'EventSchemas::Registry', { RegistryName: name });
  add('PolicyRegistryPolicy', 'EventSchemas::RegistryPolicy', {
    RegistryName: name,
    Policy: versioned('schemas:DescribeRegistry', registry.getAtt('RegistryArn').toString()),
  }).addDependency(registry);

  add('PolicyKey', 'KMS::Key', {
    PendingWindowInDays: 7,
    KeyPolicy: policy('kms:Decrypt', '*', [
      {
        Effect: 'Allow',
        Principal: { AWS: `arn:aws:iam::${account}:root` },
        Action: 'kms:*',
        Resource: '*',
      },
    ]),
  });
  const secret = add('PolicySecret', 'SecretsManager::Secret', { GenerateSecretString: {} });
  add('PolicySecretPolicy', 'SecretsManager::ResourcePolicy', {
    SecretId: secret.ref,
    ResourcePolicy: policy('secretsmanager:GetSecretValue', '*'),
  });

  add('PolicyImages', 'ECR::Repository', {
    RepositoryPolicyText: policy('ecr:BatchGetImage'),
  });
  add('PolicyFiles', 'EFS::FileSystem', {
    FileSystemPolicy: policy('elasticfilesystem:ClientMount'),
  });
  add('PolicyLogs', 'Logs::LogGroup', {
    LogGroupName: `${name}-policy`,
    ResourcePolicyDocument: policy(
      'logs:PutLogEvents',
      `arn:aws:logs:${region}:${account}:log-group:${name}-policy:*`
    ),
  });
  add('PolicyVault', 'Backup::BackupVault', {
    BackupVaultName: `${name}-policy`,
    AccessPolicy: policy('backup:CopyIntoBackupVault', '*'),
  });

  const domain = add('PolicyDomain', 'CodeArtifact::Domain', {
    DomainName: 'cdkd-drift-no-snapshot',
    PermissionsPolicyDocument: policy('codeartifact:DescribeDomain', '*'),
  });
  add('PolicyPackages', 'CodeArtifact::Repository', {
    DomainName: domain.getAtt('Name').toString(),
    RepositoryName: 'cdkd-drift-no-snapshot',
    PermissionsPolicyDocument: policy('codeartifact:DescribeRepository', '*'),
  });
  add('PolicyApi', 'ApiGateway::RestApi', {
    Name: `${name}-policy`,
    Policy: policy('execute-api:Invoke', 'execute-api:/*'),
  });
  const network = add('PolicyNetwork', 'VpcLattice::ServiceNetwork', {
    Name: 'cdkd-drift-no-snapshot',
    AuthType: 'AWS_IAM',
  });
  add('PolicyNetworkPolicy', 'VpcLattice::AuthPolicy', {
    ResourceIdentifier: network.ref,
    Policy: policy('vpc-lattice-svcs:Invoke', '*'),
  });

  const keySchema = {
    AttributeDefinitions: [{ AttributeName: 'a', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'a', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
  };
  const tablePolicy = (table: string): object => ({
    PolicyDocument: policy(
      'dynamodb:GetItem',
      `arn:aws:dynamodb:${region}:${account}:table/${table}`
    ),
  });
  add('PolicyTable', 'DynamoDB::Table', {
    ...keySchema,
    TableName: `${name}-policy`,
    ResourcePolicy: tablePolicy(`${name}-policy`),
  });
  add('PolicyGlobalTable', 'DynamoDB::GlobalTable', {
    ...keySchema,
    TableName: `${name}-global`,
    Replicas: [{ Region: region, ResourcePolicy: tablePolicy(`${name}-global`) }],
  });
}
