import * as cdk from 'aws-cdk-lib';
import * as amplify from 'aws-cdk-lib/aws-amplify';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as events from 'aws-cdk-lib/aws-events';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as location from 'aws-cdk-lib/aws-location';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';

/**
 * Phase 1 declares every property under test, 2 removes it or moves it to its other spelling
 * beside an ordinary change, 3 puts some back beside a failing queue for the rollback, 4 turns the
 * app's kept settings off.
 * covers: AWS::Amplify::App
 * covers: AWS::Amplify::Branch
 * covers: AWS::StepFunctions::StateMachineAlias
 * covers: AWS::StepFunctions::StateMachineVersion
 * covers: AWS::Events::EventBusPolicy
 * covers: AWS::KinesisFirehose::DeliveryStream
 * covers: AWS::CloudFormation::StackSet
 * covers: AWS::Location::APIKey
 * covers: AWS::ServiceCatalog::ServiceAction
 * covers: AWS::Cognito::ManagedLoginBranding
 */
export class CcWriteOnlyUnreadRemovalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const name = `cdkd-wur-${process.env.WUR_SUFFIX ?? 'local'}`;
    const phase = process.env.WUR_PHASE ?? '1';
    const declared = phase === '1';
    const readded = declared || phase === '3';
    const off = phase === '4';
    const text = declared ? 'one' : 'two';
    // Its own text shows on AWS whether the rollback put the app and the alias back.
    const rolledBack = phase === '3' ? 'three' : text;

    const basicAuth = { enableBasicAuth: true, username: 'cdkd', password: 'cdkd-integ-dummy' };
    const app = new amplify.CfnApp(this, 'App', {
      name,
      description: rolledBack,
      basicAuthConfig: readded ? basicAuth : off ? { enableBasicAuth: false } : undefined,
      autoBranchCreationConfig: off
        ? { enableAutoBranchCreation: false }
        : readded
        ? {
            enableAutoBranchCreation: true,
            autoBranchCreationPatterns: ['feat/*'],
            enableAutoBuild: false,
          }
        : undefined,
    });
    new amplify.CfnBranch(this, 'Branch', {
      appId: app.attrAppId,
      branchName: 'main',
      description: text,
      basicAuthConfig: declared ? basicAuth : undefined,
    });

    const role = new iam.Role(this, 'StatesRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });
    const machine = new sfn.CfnStateMachine(this, 'Machine', {
      roleArn: role.roleArn,
      definitionString: JSON.stringify({
        Comment: text,
        StartAt: 'A',
        States: { A: { Type: 'Pass', End: true } },
      }),
    });
    const version = (versionId: string, revision?: string) => {
      const made = new sfn.CfnStateMachineVersion(this, versionId, {
        stateMachineArn: machine.ref,
        stateMachineRevisionId: revision,
      });
      made.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      return made;
    };
    const first = version('First');
    const current = declared ? first : version('Second', machine.attrStateMachineRevisionId);
    const alias = new sfn.CfnStateMachineAlias(this, 'Alias', {
      name: 'live',
      description: rolledBack,
      deploymentPreference: readded
        ? { stateMachineVersionArn: current.ref, type: 'ALL_AT_ONCE' }
        : undefined,
      routingConfiguration: readded
        ? undefined
        : [{ stateMachineVersionArn: current.ref, weight: 100 }],
    });

    const bus = new events.CfnEventBus(this, 'Bus', { name });
    const policy = new events.CfnEventBusPolicy(this, 'BusPolicy', {
      eventBusName: bus.ref,
      statementId: 's',
      ...(readded
        ? {
            action: 'events:PutEvents',
            principal: '*',
            condition: { type: 'StringEquals', key: 'aws:PrincipalOrgID', value: 'o-cdkdinteg0' },
          }
        : {
            statement: {
              Effect: 'Allow',
              Principal: { AWS: `arn:${this.partition}:iam::${this.account}:root` },
              Action: 'events:PutEvents',
              Resource: bus.attrArn,
            },
          }),
    });

    const bucket = new s3.CfnBucket(this, 'Bucket', { bucketName: name });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const delivery = new iam.Role(this, 'DeliveryRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    const destination = {
      bucketArn: bucket.attrArn,
      roleArn: delivery.roleArn,
      bufferingHints: { intervalInSeconds: readded ? 60 : 120, sizeInMBs: 5 },
    };
    const stream = new firehose.CfnDeliveryStream(this, 'Stream', {
      deliveryStreamName: name,
      deliveryStreamType: 'DirectPut',
      s3DestinationConfiguration: readded ? destination : undefined,
      extendedS3DestinationConfiguration: readded
        ? undefined
        : {
            ...destination,
            processingConfiguration: {
              enabled: true,
              processors: [
                {
                  type: 'AppendDelimiterToRecord',
                  parameters: [{ parameterName: 'Delimiter', parameterValue: '\\n' }],
                },
              ],
            },
          },
    });

    new cdk.CfnStackSet(this, 'StackSet', {
      stackSetName: name,
      permissionModel: 'SELF_MANAGED',
      description: text,
      operationPreferences: declared
        ? { maxConcurrentCount: 1, failureToleranceCount: 0 }
        : undefined,
      templateBody: JSON.stringify({
        Resources: { W: { Type: 'AWS::CloudFormation::WaitConditionHandle' } },
      }),
    });

    new location.CfnAPIKey(this, 'MapKey', {
      keyName: name,
      description: text,
      noExpiry: declared ? true : undefined,
      forceUpdate: declared ? true : undefined,
      restrictions: {
        allowActions: ['geo-places:Geocode'],
        allowResources: [`arn:${this.partition}:geo-places:${this.region}::provider/default`],
      },
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new servicecatalog.CfnServiceAction(this, 'Action', {
      name,
      definitionType: 'SSM_AUTOMATION',
      description: text,
      acceptLanguage: declared ? 'en' : undefined,
      definition: [
        { key: 'Name', value: 'AWS-RestartEC2Instance' },
        { key: 'Version', value: '1' },
      ],
    });

    const pool = new cognito.CfnUserPool(this, 'Pool', {
      userPoolName: name,
      userPoolTier: 'ESSENTIALS',
    });
    pool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const client = new cognito.CfnUserPoolClient(this, 'Client', { userPoolId: pool.ref });
    new cognito.CfnManagedLoginBranding(this, 'Branding', {
      userPoolId: pool.ref,
      clientId: client.ref,
      useCognitoProvidedValues: declared ? true : undefined,
      returnMergedResources: declared ? true : undefined,
      settings: declared ? undefined : { components: {} },
    });

    if (phase === '3') {
      // Below SQS's 60 s minimum, so the create fails after the updates.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      for (const updated of [app, alias, policy, stream]) failing.addDependency(updated);
    }
  }
}
