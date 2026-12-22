import * as cdk from 'aws-cdk-lib';
import * as amplify from 'aws-cdk-lib/aws-amplify';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as codestarconnections from 'aws-cdk-lib/aws-codestarconnections';
import * as dms from 'aws-cdk-lib/aws-dms';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * The connection stays PENDING: pipelines create without the OAuth handshake, and their executions
 * fail at the source.
 * covers: AWS::Amplify::App
 * covers: AWS::Batch::JobDefinition
 * covers: AWS::Cassandra::Keyspace
 * covers: AWS::Cassandra::Table
 * covers: AWS::CodePipeline::Pipeline
 * covers: AWS::CodeStarConnections::Connection
 * covers: AWS::DMS::EventSubscription
 * covers: AWS::DocDB::EventSubscription
 * covers: AWS::SNS::Topic
 */
export class CcReadBackEmptyListsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updated = process.env.CDKD_TEST_UPDATE === 'true';

    const bucket = new s3.CfnBucket(this, 'Artifacts', {
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const connection = new codestarconnections.CfnConnection(this, 'Conn', {
      // At most 32 characters, unique per account and region.
      connectionName: this.stackName,
      providerType: 'GitHub',
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });

    const role = new iam.CfnRole(this, 'PipelineRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'codepipeline.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'pipeline',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: ['s3:GetObject', 's3:PutObject', 's3:GetBucketVersioning'],
                Resource: [bucket.attrArn, cdk.Fn.join('', [bucket.attrArn, '/*'])],
              },
              {
                Effect: 'Allow',
                Action: 'codestar-connections:UseConnection',
                Resource: connection.attrConnectionArn,
              },
            ],
          },
        },
      ],
    });

    const pipeline = (logicalId: string, triggers: boolean): codepipeline.CfnPipeline =>
      new codepipeline.CfnPipeline(this, logicalId, {
        pipelineType: 'V2',
        roleArn: role.attrArn,
        artifactStore: { type: 'S3', location: bucket.ref },
        variables: [{ name: 'V1', defaultValue: updated ? 'y' : 'x' }],
        ...(triggers
          ? {
              triggers: [
                {
                  providerType: 'CodeStarSourceConnection',
                  gitConfiguration: {
                    sourceActionName: 'Src',
                    push: [{ branches: { includes: ['main'] } }],
                  },
                },
              ],
            }
          : {}),
        stages: [
          {
            name: 'Source',
            actions: [
              {
                name: 'Src',
                actionTypeId: {
                  category: 'Source',
                  owner: 'AWS',
                  provider: 'CodeStarSourceConnection',
                  version: '1',
                },
                configuration: {
                  ConnectionArn: connection.attrConnectionArn,
                  FullRepositoryId: 'go-to-k/cdkd-integ-none',
                  BranchName: 'main',
                },
                outputArtifacts: [{ name: 'SrcOut' }],
              },
            ],
          },
          {
            name: 'Approve',
            actions: [
              {
                name: 'Gate',
                actionTypeId: {
                  category: 'Approval',
                  owner: 'AWS',
                  provider: 'Manual',
                  version: '1',
                },
              },
            ],
          },
        ],
        // The empty-value tag is deliberate: `Value` is required, so the update must keep it.
        tags: [
          { key: 'cdkd-integ', value: this.stackName },
          { key: 'cdkd-empty', value: '' },
        ],
      });

    // The table in this keyspace is created PROVISIONED so its read model holds a computed
    // WarmThroughput; the update then removes BillingMode.
    const keyspace = new cassandra.CfnKeyspace(this, 'Ks', {
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    // Declared only from Phase 3d on, so the earlier stack-wide drift phases never read MrKs.
    const ksTag = process.env.CDKD_TEST_KS_TAG;
    if (ksTag !== undefined) {
      const home = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';
      new cassandra.CfnKeyspace(this, 'MrKs', {
        replicationSpecification: {
          replicationStrategy: 'MULTI_REGION',
          regionList: [home, home === 'us-west-2' ? 'us-east-1' : 'us-west-2'],
        },
        tags: [
          { key: 'cdkd-integ', value: this.stackName },
          { key: 'cdkd-8485', value: ksTag },
        ],
      });
    }
    const table = new cassandra.CfnTable(this, 'Tbl', {
      keyspaceName: keyspace.ref,
      partitionKeyColumns: [{ columnName: 'pk', columnType: 'text' }],
      ...(updated
        ? {}
        : {
            billingMode: {
              mode: 'PROVISIONED',
              provisionedThroughput: { readCapacityUnits: 5, writeCapacityUnits: 5 },
            },
          }),
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new cdk.CfnOutput(this, 'TableName', { value: table.ref });

    const topic = new sns.CfnTopic(this, 'SubTopic', {
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    const dmsSub = new dms.CfnEventSubscription(this, 'DmsSub', {
      snsTopicArn: topic.ref,
      enabled: updated,
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    const docDbSub = new docdb.CfnEventSubscription(this, 'DocDbSub', {
      snsTopicArn: topic.ref,
      enabled: updated,
    });
    new cdk.CfnOutput(this, 'DmsSubName', { value: dmsSub.ref });
    new cdk.CfnOutput(this, 'DocDbSubName', { value: docDbSub.ref });

    const execRole = new iam.CfnRole(this, 'JdExecRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'ecs-tasks.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    const image = 'public.ecr.aws/amazonlinux/amazonlinux:latest';
    const resources = [
      { type: 'VCPU', value: '1' },
      { type: 'MEMORY', value: '2048' },
    ];
    const platform = updated ? {} : { platformCapabilities: ['FARGATE'] };
    const jdCont = new batch.CfnJobDefinition(this, 'JdCont', {
      jobDefinitionName: `${this.stackName}-cont`,
      type: 'container',
      ...platform,
      containerProperties: {
        image,
        executionRoleArn: execRole.attrArn,
        resourceRequirements: resources,
      },
      tags: { 'cdkd-integ': this.stackName },
    });
    const jdEcs = new batch.CfnJobDefinition(this, 'JdEcs', {
      jobDefinitionName: `${this.stackName}-ecs`,
      type: 'container',
      ...platform,
      ecsProperties: {
        taskProperties: [
          {
            executionRoleArn: execRole.attrArn,
            containers: [
              { name: 'main', essential: true, image, resourceRequirements: resources },
            ],
          },
        ],
      },
      tags: { 'cdkd-integ': this.stackName },
    });
    new cdk.CfnOutput(this, 'JdContName', { value: jdCont.ref });
    new cdk.CfnOutput(this, 'JdEcsName', { value: jdEcs.ref });

    const ampStep = process.env.CDKD_TEST_AMP_STEP;
    const ampDescription =
      ampStep === 'after'
        ? 'cdkd-8168-d4'
        : ampStep === 'removed'
          ? 'cdkd-8168-d3'
          : updated
            ? 'cdkd-8168-d2'
            : 'cdkd-8168-d1';
    const ampApp = new amplify.CfnApp(this, 'AmpApp', {
      name: `${this.stackName}-amp`,
      description: ampDescription,
      ...(ampStep === undefined
        ? {
            customHeaders:
              "customHeaders:\n  - pattern: '**'\n    headers:\n      - key: X-Cdkd-Test\n        value: v8168\n",
          }
        : {}),
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
    new cdk.CfnOutput(this, 'AmpAppId', { value: ampApp.attrAppId });

    const trig = pipeline('Trig1', true);
    const noTrig = pipeline('NoTrig', false);
    new cdk.CfnOutput(this, 'Trig1Name', { value: trig.ref });
    new cdk.CfnOutput(this, 'NoTrigName', { value: noTrig.ref });
  }
}
