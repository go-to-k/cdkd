import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * Phase 1 creates, 2 sets the model package's ApprovalDescription (its create handler drops it),
 * 3 removes every property under test, 4 adds two back beside a failing queue for the rollback.
 * covers: AWS::S3Files::FileSystem
 * covers: AWS::Events::Connection
 * covers: AWS::Events::Archive
 * covers: AWS::DataSync::LocationObjectStorage
 * covers: AWS::SageMaker::ModelPackage
 */
export class CcRemovalCfnCompletesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.CRC_SUFFIX ?? 'local';
    const phase = process.env.CRC_PHASE ?? '1';
    const declared = phase === '1' || phase === '2';
    const readded = declared || phase === '4';
    const name = `cdkd-crc-${suffix}`;

    const bucket = new s3.CfnBucket(this, 'Bucket', {
      bucketName: name,
      versioningConfiguration: { status: 'Enabled' },
      tags: [{ key: 'aws-cdk:auto-delete-objects', value: 'true' }],
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const role = new iam.Role(this, 'FilesRole', {
      roleName: name,
      assumedBy: new iam.ServicePrincipal('elasticfilesystem.amazonaws.com'),
      inlinePolicies: {
        p: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['s3:*'], resources: [bucket.attrArn, `${bucket.attrArn}/*`] }),
            new iam.PolicyStatement({ actions: ['events:*'], resources: ['*'] }),
          ],
        }),
      },
    });
    const files = new cdk.CfnResource(this, 'Files', {
      type: 'AWS::S3Files::FileSystem',
      properties: {
        Bucket: bucket.attrArn,
        RoleArn: role.roleArn,
        SynchronizationConfiguration: readded
          ? {
              ImportDataRules: [{ Prefix: '', Trigger: 'ON_FILE_ACCESS', SizeLessThan: 65536 }],
              ExpirationDataRules: [{ DaysAfterLastAccess: 7 }],
            }
          : undefined,
      },
    });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: [`${this.region}a`, `${this.region}b`],
      natGateways: 0,
      subnetConfiguration: [{ name: 'i', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
      restrictDefaultSecurityGroup: false,
    });
    const gateway = new cdk.CfnResource(this, 'Gateway', {
      type: 'AWS::VpcLattice::ResourceGateway',
      properties: {
        Name: name,
        VpcIdentifier: vpc.vpcId,
        SubnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
      },
    });
    const target = new cdk.CfnResource(this, 'Target', {
      type: 'AWS::VpcLattice::ResourceConfiguration',
      properties: {
        Name: name,
        ResourceGatewayId: gateway.getAtt('Id'),
        ResourceConfigurationType: 'SINGLE',
        ProtocolType: 'TCP',
        PortRanges: ['443'],
        ResourceConfigurationDefinition: {
          DnsResource: { DomainName: 'example.com', IpAddressType: 'IPV4' },
        },
      },
    });
    const connection = new cdk.CfnResource(this, 'Connection', {
      type: 'AWS::Events::Connection',
      properties: {
        Name: name,
        Description: 'cdkd integ',
        AuthorizationType: 'API_KEY',
        AuthParameters: {
          ApiKeyAuthParameters: { ApiKeyName: 'k', ApiKeyValue: 'cdkd-integ-dummy' },
        },
        InvocationConnectivityParameters: readded
          ? { ResourceParameters: { ResourceConfigurationArn: target.getAtt('Arn') } }
          : undefined,
      },
    });

    const key = (id: string) => {
      const made = new kms.Key(this, id, {
        pendingWindow: cdk.Duration.days(7),
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      made.grantEncryptDecrypt(new iam.ServicePrincipal('events.amazonaws.com'));
      made.addToResourcePolicy(
        new iam.PolicyStatement({
          principals: [new iam.ServicePrincipal('events.amazonaws.com')],
          actions: ['kms:DescribeKey'],
          resources: ['*'],
        })
      );
      made.addToResourcePolicy(
        new iam.PolicyStatement({
          principals: [new iam.AnyPrincipal()],
          actions: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
          resources: ['*'],
          conditions: {
            ArnEquals: {
              'aws:PrincipalArn': `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:role/aws-service-role/datasync.amazonaws.com/AWSServiceRoleForDataSync`,
            },
          },
        })
      );
      return made;
    };
    const first = key('KeyA');
    const second = key('KeyB');

    const bus = new events.CfnEventBus(this, 'Bus', { name });
    new cdk.CfnResource(this, 'Archive', {
      type: 'AWS::Events::Archive',
      properties: {
        ArchiveName: name,
        SourceArn: bus.attrArn,
        // Its removal is refused alone; the key change lifts it, and AWS keeps the text.
        Description: declared ? 'cdkd integ archive' : undefined,
        KmsKeyIdentifier: declared ? first.keyArn : second.keyArn,
      },
    });

    new cdk.CfnResource(this, 'Location', {
      type: 'AWS::DataSync::LocationObjectStorage',
      properties: {
        ServerHostname: 'example.com',
        BucketName: 'cdkd-integ',
        AccessKey: 'cdkdinteg',
        SecretKey: 'cdkd-integ-dummy',
        CmkSecretConfig: declared ? { KmsKeyArn: first.keyArn } : undefined,
      },
    });

    const group = new cdk.CfnResource(this, 'PackageGroup', {
      type: 'AWS::SageMaker::ModelPackageGroup',
      properties: { ModelPackageGroupName: name },
    });
    new cdk.CfnResource(this, 'Package', {
      type: 'AWS::SageMaker::ModelPackage',
      properties: {
        ModelPackageGroupName: group.ref,
        ModelApprovalStatus: 'Approved',
        ApprovalDescription: phase === '1' ? 'first' : phase === '2' ? 'second' : undefined,
        InferenceSpecification: {
          Containers: [
            { Image: '683313688378.dkr.ecr.us-east-1.amazonaws.com/sagemaker-scikit-learn:1.2-1-cpu-py3' },
          ],
          SupportedContentTypes: ['text/csv'],
          SupportedResponseMIMETypes: ['text/csv'],
          SupportedRealtimeInferenceInstanceTypes: ['ml.m5.large'],
          SupportedTransformInstanceTypes: ['ml.m5.large'],
        },
      },
    });

    if (phase === '4') {
      // Below SQS's 60 s minimum, so the create fails after both updates.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.addDependency(files);
      failing.addDependency(connection);
    }
  }
}
