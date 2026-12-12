import * as cdk from 'aws-cdk-lib';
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
 * Two V2 CodePipelines whose Cloud Control read model holds empty lists the
 * template never declares (issue #8078).
 *
 * `AWS::CodePipeline::Pipeline` goes through Cloud Control, which applies an
 * update patch on top of the model its read handler returns. A V2 pipeline's
 * model spells the trigger lists the template leaves out as `[]`
 * (`GitConfiguration.PullRequest`, `Push[].Branches.Excludes`), and
 * `UpdatePipeline` refuses an empty list ("Member must have length greater
 * than or equal to 1"), so every update failed, where CloudFormation applies
 * it.
 *
 * - `Trig1` declares the minimal CodeStarSourceConnection trigger (push to
 *   `main`).
 * - `NoTrig` declares no `Triggers`.
 *
 * `CDKD_TEST_UPDATE=true` changes only the `Variables` default of each
 * (`x` -> `y`). The connection stays PENDING (nobody completes its OAuth
 * handshake): creating a pipeline over it needs no handshake, and the
 * pipelines' first executions fail at the source, which this fixture does not
 * look at.
 *
 * - `Tbl`, an `AWS::Cassandra::Table` created PROVISIONED 5/5: its read model
 *   holds the `WarmThroughput` AWS computed from that mode. The update removes
 *   `BillingMode` (on-demand), which Keyspaces refused while the read-back
 *   provisioned `WarmThroughput` rode along.
 *
 * - `DmsSub` / `DocDbSub`, event subscriptions declaring only `SnsTopicArn`
 *   and `Enabled: false` (issue #8093). Their read model holds
 *   `EventCategories: []`, and the update flips `Enabled` to true: sending
 *   that empty list back beside the unset `SourceType` was refused ("If
 *   SourceType is null, Categories must also be null").
 *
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
        // An empty-value tag: legal, and the update must keep it (its `Value`
        // is required, so the undeclared-empty pass never removes it).
        tags: [
          { key: 'cdkd-integ', value: this.stackName },
          { key: 'cdkd-empty', value: '' },
        ],
      });

    // A Keyspaces table whose read model holds the WarmThroughput AWS
    // computed from its provisioned BillingMode (5/5). The update removes
    // BillingMode (on-demand), which Keyspaces refused while the read-back
    // provisioned WarmThroughput rode along (#8078, measured in #8040).
    const keyspace = new cassandra.CfnKeyspace(this, 'Ks', {
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });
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

    // Event subscriptions with no SourceType / EventCategories (#8093).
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

    const trig = pipeline('Trig1', true);
    const noTrig = pipeline('NoTrig', false);
    new cdk.CfnOutput(this, 'Trig1Name', { value: trig.ref });
    new cdk.CfnOutput(this, 'NoTrigName', { value: noTrig.ref });
  }
}
