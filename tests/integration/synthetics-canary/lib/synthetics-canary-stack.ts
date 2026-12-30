import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';

/**
 * Canary must never start, keeping the bucket empty. Retired RuntimeVersions fail CREATE (aws
 * synthetics describe-runtime-versions).
 */
export class SyntheticsCanaryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const artifacts = new s3.Bucket(this, 'Artifacts', {
      bucketName: `${this.stackName.toLowerCase()}-artifacts`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, 'CanaryRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    artifacts.grantReadWrite(role);
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListAllMyBuckets', 's3:GetBucketLocation'],
        resources: ['*'],
      })
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: ['arn:aws:logs:*:*:*'],
      })
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'CloudWatchSynthetics' } },
      })
    );

    const scheduleExpr =
      process.env.CDKD_TEST_UPDATE === 'true' ? 'rate(1 hour)' : 'rate(30 minutes)';

    new synthetics.CfnCanary(this, 'Canary', {
      // Canary names are lowercase, max 21 chars.
      name: 'cdkd-integ-canary',
      artifactS3Location: `s3://${artifacts.bucketName}/canary`,
      executionRoleArn: role.roleArn,
      runtimeVersion: 'syn-nodejs-puppeteer-16.1',
      code: {
        handler: 'index.handler',
        script:
          "const synthetics = require('Synthetics');\nexports.handler = async () => { return 'ok'; };\n",
      },
      schedule: { expression: scheduleExpr },
      runConfig: { timeoutInSeconds: 60 },
      startCanaryAfterCreation: false,
    });

    // Puppeteer runtimes up to 10.0 publish code as a layer (read-only Code.SourceLocationArn);
    // later ones do not.
    const layerScript = process.env.CDKD_TEST_UPDATE === 'true' ? 'ok-v2' : 'ok';
    new synthetics.CfnCanary(this, 'LayerCanary', {
      name: 'cdkd-integ-canary-l10',
      artifactS3Location: `s3://${artifacts.bucketName}/canary-l10`,
      executionRoleArn: role.roleArn,
      runtimeVersion: 'syn-nodejs-puppeteer-10.0',
      code: {
        handler: 'index.handler',
        script:
          "const synthetics = require('Synthetics');\n" +
          `exports.handler = async () => { return '${layerScript}'; };\n`,
      },
      schedule: { expression: 'rate(1 hour)' },
      runConfig: { timeoutInSeconds: 60 },
      startCanaryAfterCreation: false,
      provisionedResourceCleanup: 'AUTOMATIC',
    });

    // late-trust: the role is made in the same deploy, and verify.sh lets Lambda assume it later.
    // broken: the primary works and its replica cannot be made.
    const replicaName = process.env.CDKD_TEST_REPLICA_NAME;
    const replicaMode = process.env.CDKD_TEST_REPLICA_MODE;
    if (replicaName && process.env.CDKD_TEST_REPLICA_REGION && process.env.CDKD_TEST_REPLICA_TAG) {
      const replicaRole =
        replicaMode === 'late-trust'
          ? new iam.Role(this, 'ReplicaRole', {
              roleName: `${replicaName}-role`,
              description: `cdkd replica probe ${process.env.CDKD_TEST_REPLICA_TAG}`,
              assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
            })
          : role;
      const target = new synthetics.CfnCanary(this, 'ReplicaCanary', {
        name: replicaName,
        artifactS3Location: `s3://${artifacts.bucketName}/replica`,
        executionRoleArn: replicaRole.roleArn,
        runtimeVersion: 'syn-nodejs-puppeteer-19.1',
        code: { handler: 'index.handler', script: "exports.handler = async () => { return 'ok'; };\n" },
        schedule: { expression: 'rate(1 hour)' },
        runConfig: { timeoutInSeconds: 60 },
        startCanaryAfterCreation: false,
        // OFF: the delete of the failed canary leaves its functions, which cdkd has to remove.
        provisionedResourceCleanup: replicaMode === 'broken' ? 'OFF' : 'AUTOMATIC',
        tags: [{ key: 'Probe', value: process.env.CDKD_TEST_REPLICA_TAG }],
      });
      // Override keeps this Cloud Control shape on every supported CDK version.
      target.addPropertyOverride('Replicas', [
        {
          Location: process.env.CDKD_TEST_REPLICA_REGION,
          ...(replicaMode === 'broken' && {
            VpcConfig: {
              SubnetIds: ['subnet-00000000000000000'],
              SecurityGroupIds: ['sg-00000000000000000'],
            },
          }),
        },
      ]);
      target.overrideLogicalId('ReplicaCanary');
    }
  }
}
