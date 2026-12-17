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
 * - `JdCont` / `JdEcs`, FARGATE job definitions (one with
 *   `ContainerProperties`, one with `EcsProperties`) that declare no platform
 *   version (issue #8165). Their read models hold the AWS-filled
 *   `ContainerProperties.FargatePlatformConfiguration` /
 *   `EcsProperties.TaskProperties[0].PlatformVersion` (`LATEST`). The update
 *   removes `PlatformCapabilities` (FARGATE -> EC2), which Batch refused while
 *   the read-back value rode along ("... not applicable for EC2").
 *
 * - `AmpApp`, an Amplify app declaring `CustomHeaders` as the console's YAML
 *   (issue #8168). Its read model spells them as the inner JSON array, and
 *   the update changes only `Description`: re-sending the read-back spelling
 *   was refused ("Invalid spec, yaml parsing error: Invalid spec, top level
 *   must be key value pairs"). Then (`CDKD_TEST_AMP_STEP`) `CustomHeaders`
 *   leaves the template and a later Description-only update follows: the
 *   read-back JSON rode along there too, so the app could not be updated.
 *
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
    // go-to-k/cdkd#8485 (Phase 3d): a multi-region keyspace, then a tags-only
    // redeploy (CDKD_TEST_KS_TAG). Re-sending the unchanged RegionList (a
    // write-only member) made Keyspaces refuse every update ("No new
    // replication region provided."). Two regions, no tables. Declared only
    // from Phase 3d on (the last deploys), so the stack-wide drift phases
    // before it never read it.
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

    // FARGATE job definitions declaring no platform version (#8165). The
    // update drops PlatformCapabilities (FARGATE -> EC2).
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

    // CustomHeaders declared as YAML, read back as JSON (#8168). The update
    // changes only Description.
    // CDKD_TEST_AMP_STEP (after the drift phase): `removed` drops
    // CustomHeaders (AWS keeps them) with Description d3; `after` then
    // changes only Description (d4), which used to re-send the read-back JSON.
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
