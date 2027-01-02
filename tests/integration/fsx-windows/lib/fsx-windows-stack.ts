import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as fsx from 'aws-cdk-lib/aws-fsx';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::FSx::FileSystem
 * covers: AWS::EC2::VPC
 */
export class FsxWindowsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isDeployTypeChange = process.env.CDKD_TEST_DEPLOYTYPE_CHANGE === 'true';
    const activeDirectoryId = process.env.FSX_AD_ID;
    cdk.Tags.of(this).add('cdkd-integ', this.stackName);

    // The Managed AD needs two subnets in different AZs.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
        },
      ],
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'SubnetIdA', { value: vpc.publicSubnets[0].subnetId });
    new cdk.CfnOutput(this, 'SubnetIdB', { value: vpc.publicSubnets[1].subnetId });

    const service = { Service: 'fsx.amazonaws.com' };
    const condition = {
      StringEquals: { 'aws:SourceAccount': this.account },
      ArnLike: {
        'aws:SourceArn': this.formatArn({
          service: 'fsx',
          resource: 'file-system',
          resourceName: '*',
        }),
      },
    };
    const key = new kms.CfnKey(this, 'JoinKey', {
      pendingWindowInDays: 7,
      keyPolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:${this.partition}:iam::${this.account}:root` },
            Action: 'kms:*',
            Resource: '*',
          },
          {
            Effect: 'Allow',
            Principal: service,
            Action: ['kms:Decrypt', 'kms:DescribeKey'],
            Resource: '*',
            Condition: {
              ...condition,
              StringEquals: {
                ...condition.StringEquals,
                'kms:ViaService': `secretsmanager.${this.region}.${this.urlSuffix}`,
              },
            },
          },
        ],
      },
    });
    const secret = new secretsmanager.CfnSecret(this, 'JoinSecret', {
      name: this.stackName,
      kmsKeyId: key.attrArn,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          CUSTOMER_MANAGED_ACTIVE_DIRECTORY_USERNAME: 'Admin',
        }),
        generateStringKey: 'CUSTOMER_MANAGED_ACTIVE_DIRECTORY_PASSWORD',
        passwordLength: 32,
        requireEachIncludedType: true,
        excludeCharacters: '"#$%&\'()*+,./:;<=>?@[\\]^_`{|}~',
      },
    });
    const policy = new secretsmanager.CfnResourcePolicy(this, 'JoinPolicy', {
      secretId: secret.ref,
      blockPublicPolicy: true,
      resourcePolicy: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: service,
            Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
            Resource: secret.ref,
            Condition: condition,
          },
        ],
      },
    });
    const audit = new logs.CfnLogGroup(this, 'Audit', {
      logGroupName: `/aws/fsx/${this.stackName}`,
      retentionInDays: 1,
    });
    const destination = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: audit.ref,
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
    new cdk.CfnOutput(this, 'JoinArn', { value: secret.ref });
    new cdk.CfnOutput(this, 'KeyId', { value: key.ref });
    new cdk.CfnOutput(this, 'AuditArn', { value: destination });

    if (!activeDirectoryId) {
      return;
    }

    const domainName = process.env.FSX_AD_DOMAIN;
    const dnsIps = process.env.FSX_AD_DNS?.split(',');
    if (!domainName || dnsIps?.length !== 2 || !dnsIps.every(Boolean)) {
      throw new Error('Set FSX_AD_DOMAIN and FSX_AD_DNS to the directory name and both DNS addresses');
    }
    const fileSystem = new fsx.CfnFileSystem(this, 'Fs', {
      fileSystemType: 'WINDOWS',
      storageCapacity: 32,
      storageType: 'SSD',
      subnetIds: [vpc.publicSubnets[0].subnetId],
      windowsConfiguration: {
        activeDirectoryId,
        deploymentType: isDeployTypeChange ? 'SINGLE_AZ_2' : 'SINGLE_AZ_1',
        throughputCapacity: 8,
        automaticBackupRetentionDays: 0,
        weeklyMaintenanceStartTime: isUpdate ? '2:06:00' : '1:05:00',
        // FSx lowercases alias names, so re-casing the kept alias is deliberately no change.
        aliases: isUpdate
          ? [`keep.${domainName}`, `add.${domainName}`]
          : [`Keep.${domainName}`, `drop.${domainName}`],
        diskIopsConfiguration: {
          mode: 'AUTOMATIC',
        },
      },
    });
    fileSystem.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    cdk.Tags.of(fileSystem).add('env', isUpdate ? 'changed' : 'test');
    if (!isUpdate) {
      cdk.Tags.of(fileSystem).add('dropme', 'yes');
    }

    new cdk.CfnOutput(this, 'FileSystemId', { value: fileSystem.ref });
    new cdk.CfnOutput(this, 'DnsName', { value: fileSystem.attrDnsName });
    new cdk.CfnOutput(this, 'ResourceArn', { value: fileSystem.attrResourceArn });

    const removed = new Set(process.env.CDKD_TEST_REMOVAL?.split(','));
    const domainParts = domainName.split('.');
    for (const id of ['DnsFs', 'SecretFs']) {
      const viaSecret = id === 'SecretFs';
      const fs = new fsx.CfnFileSystem(this, id, {
        fileSystemType: 'WINDOWS',
        storageCapacity: 32,
        storageType: 'SSD',
        subnetIds: [vpc.publicSubnets[0].subnetId],
        windowsConfiguration: {
          deploymentType: 'SINGLE_AZ_2',
          throughputCapacity: viaSecret ? 32 : 16,
          weeklyMaintenanceStartTime: removed.has(viaSecret ? 'secret' : 'dns')
            ? '2:06:00'
            : '1:05:00',
          automaticBackupRetentionDays: 0,
          selfManagedActiveDirectoryConfiguration: {
            domainName,
            organizationalUnitDistinguishedName: `OU=${domainParts[0]},DC=${domainParts.join(',DC=')}`,
            fileSystemAdministratorsGroup: 'AWS Delegated FSx Administrators',
            dnsIps: !viaSecret && removed.has('dns') ? undefined : dnsIps,
            ...(viaSecret
              ? { domainJoinServiceAccountSecret: removed.has('secret') ? undefined : secret.ref }
              : {
                  userName: 'Admin',
                  password: `{{resolve:secretsmanager:${secret.ref}:SecretString:CUSTOMER_MANAGED_ACTIVE_DIRECTORY_PASSWORD}}`,
                }),
          },
          auditLogConfiguration:
            !viaSecret || removed.has('audit')
              ? undefined
              : removed.has('disabled')
                ? { fileAccessAuditLogLevel: 'DISABLED', fileShareAccessAuditLogLevel: 'DISABLED' }
                : {
                    fileAccessAuditLogLevel: 'FAILURE_ONLY',
                    fileShareAccessAuditLogLevel: 'SUCCESS_AND_FAILURE',
                    auditLogDestination: destination,
                  },
        },
      });
      fs.node.addDependency(policy);
      fs.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      if (viaSecret) {
        const queue = new sqs.CfnQueue(this, 'FailingQueue', {
          queueName: `${this.stackName}-fail`,
          messageRetentionPeriod: process.env.CDKD_TEST_FAIL === 'true' ? 1 : 345600,
        });
        queue.addResourceDependency(fs);
        queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      }
      new cdk.CfnOutput(this, `${id}Id`, { value: fs.ref });
    }
  }
}
