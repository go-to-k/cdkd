import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lex from 'aws-cdk-lib/aws-lex';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as synthetics from 'aws-cdk-lib/aws-synthetics';
import type { Construct } from 'constructs';

const NAME = 'cdkd-integ-9774';

/**
 * covers: AWS::Lex::Bot
 * covers: AWS::Synthetics::Canary
 */
export class CcTagEntryRemovalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'full';

    const artifacts = new s3.Bucket(this, 'Artifacts', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const canaryRole = new iam.Role(this, 'CanaryRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    artifacts.grantPut(canaryRole);
    const botRole = new iam.Role(this, 'BotRole', {
      assumedBy: new iam.ServicePrincipal('lexv2.amazonaws.com'),
    });
    // Lambda refuses a role made seconds ago, and a canary with replicas is not created again.
    if (phase === 'roles') return;

    const kept = { full: ['one', 'two'], shrunk: ['one'], dropped: [] }[phase];
    if (kept === undefined) throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    const tags = kept.map((key) => ({ key, value: 'v' }));

    new lex.CfnBot(this, 'Bot', {
      name: `${NAME}-bot`,
      roleArn: botRole.roleArn,
      dataPrivacy: { ChildDirected: false },
      idleSessionTtlInSeconds: 300,
      ...(tags.length > 0 && { testBotAliasTags: tags }),
    });

    const canary = new synthetics.CfnCanary(this, 'Canary', {
      name: `${NAME}-canary`,
      artifactS3Location: `s3://${artifacts.bucketName}/canary`,
      executionRoleArn: canaryRole.roleArn,
      runtimeVersion: 'syn-nodejs-puppeteer-19.1',
      code: { handler: 'index.handler', script: 'exports.handler = async () => {};\n' },
      schedule: { expression: 'rate(0 minute)', durationInSeconds: '0' },
      startCanaryAfterCreation: false,
      provisionedResourceCleanup: 'AUTOMATIC',
    });
    canary.addPropertyOverride('Replicas', [
      {
        Location: 'us-west-2',
        ResourcesToReplicateTags: ['lambda-function'],
        ...(kept.length > 0 && { Tags: kept.map((Key) => ({ Key, Value: 'v' })) }),
      },
    ]);
  }
}
