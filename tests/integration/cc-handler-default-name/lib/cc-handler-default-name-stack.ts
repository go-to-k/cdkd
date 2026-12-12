import * as cdk from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as dax from 'aws-cdk-lib/aws-dax';
import * as dms from 'aws-cdk-lib/aws-dms';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * Un-named resources whose Cloud Control handler names them itself with a
 * random name that may start with a digit, on services that refuse one
 * (issue #8086).
 *
 * None of these types has an SDK provider, so each goes through Cloud
 * Control. Each schema leaves the name optional. Without one, the handler
 * names the resource `<25 random>-<12 random>` (DMS and Backup in mixed case),
 * and the service refuses a name that does not start with a letter: about one
 * create in four failed ("Invalid cluster parameter group name: 4yrb...",
 * "The parameter EndpointIdentifier is not a valid identifier. Identifiers
 * must begin with a letter", "Report plan names must ... start with a
 * letter"). cdkd now fills a generated, stack-derived name on the create
 * (`FALLBACK_NAME_RULES`), as CloudFormation generates one. Three DocumentDB
 * parameter groups raise the chance that the pre-fix handler draws a digit.
 *
 * `CDKD_TEST_UPDATE=true` changes only mutable properties (the DAX subnet
 * group's description, the DMS endpoint's port), so everything stays in
 * place.
 *
 * covers: AWS::DocDB::DBClusterParameterGroup
 * covers: AWS::DocDB::EventSubscription
 * covers: AWS::DAX::ParameterGroup
 * covers: AWS::DAX::SubnetGroup
 * covers: AWS::DMS::EventSubscription
 * covers: AWS::DMS::Endpoint
 * covers: AWS::Backup::ReportPlan
 */
export class CcHandlerDefaultNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const description = 'cdkd integ 8086';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const topic = new sns.Topic(this, 'Topic');
    const bucket = new s3.Bucket(this, 'ReportBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Deliberately no name on any of these: the case under test.
    for (const n of [1, 2, 3]) {
      new docdb.CfnDBClusterParameterGroup(this, `DocDbParams${n}`, {
        family: 'docdb5.0',
        description,
        parameters: {},
      });
    }
    new docdb.CfnEventSubscription(this, 'DocDbSubscription', {
      snsTopicArn: topic.topicArn,
      enabled: false,
    });
    new dax.CfnParameterGroup(this, 'DaxParams', { description });
    new dax.CfnSubnetGroup(this, 'DaxSubnets', {
      description: updating ? 'cdkd integ 8086 updated' : description,
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    new dms.CfnEventSubscription(this, 'DmsSubscription', {
      snsTopicArn: topic.topicArn,
      enabled: false,
    });
    // DMS does not connect to the server on create; the password opens nothing.
    new dms.CfnEndpoint(this, 'DmsEndpoint', {
      endpointType: 'source',
      engineName: 'mysql',
      serverName: 'cdkd-integ-8086.invalid',
      port: updating ? 3307 : 3306,
      username: 'cdkd',
      password: 'cdkd-integ-8086-not-a-secret',
    });
    // Both props are untyped in the L1, so their keys are spelled as CloudFormation's.
    new backup.CfnReportPlan(this, 'ReportPlan', {
      reportDeliveryChannel: { S3BucketName: bucket.bucketName },
      reportSetting: { ReportTemplate: 'BACKUP_JOB_REPORT' },
    });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
  }
}
