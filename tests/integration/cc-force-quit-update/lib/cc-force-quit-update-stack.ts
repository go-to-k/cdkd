import * as cdk from 'aws-cdk-lib';
import * as cassandra from 'aws-cdk-lib/aws-cassandra';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

/**
 * A Keyspaces table: each of its two changes takes AWS about 25 s, long enough to interrupt.
 *
 * covers: AWS::Cassandra::Keyspace
 * covers: AWS::Cassandra::Table
 */
export class CcForceQuitUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const v2 = process.env['FIXTURE_VERSION'] === 'v2';

    const keyspace = new cassandra.CfnKeyspace(this, 'Keyspace', {
      keyspaceName: 'cdkd_cc_force_quit_update',
    });
    const table = new cassandra.CfnTable(this, 'Table', {
      keyspaceName: keyspace.ref,
      tableName: 'items',
      partitionKeyColumns: [{ columnName: 'id', columnType: 'text' }],
      defaultTimeToLive: v2 ? 7200 : 3600,
      pointInTimeRecoveryEnabled: v2,
    });
    table.addDependency(keyspace);
  }
}

/**
 * A custom resource whose handler works for 25 s on an update, and answers only then. What it did
 * is read from an SSM parameter of its own.
 *
 * covers: AWS::CloudFormation::CustomResource
 */
export class SlowHandlerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const parameterName = '/cdkd-integ/cc-force-quit-update';
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: '/aws/lambda/cdkd-integ-force-quit-handler',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const handler = new lambda.Function(this, 'Handler', {
      functionName: 'cdkd-integ-force-quit-handler',
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(90),
      logGroup,
      environment: { PARAMETER: parameterName },
      code: lambda.Code.fromInline(`
import json, os, time, urllib.request
import boto3

def handler(event, context):
    ssm, name = boto3.client('ssm'), os.environ['PARAMETER']
    put = lambda value: ssm.put_parameter(Name=name, Value=value, Type='String', Overwrite=True)
    kind = event['RequestType']
    if kind == 'Delete':
        try:
            ssm.delete_parameter(Name=name)
        except ssm.exceptions.ParameterNotFound:
            pass
    else:
        if kind == 'Update':
            put('working')
            time.sleep(25)
        put(event['ResourceProperties']['Setting'])
    body = {'Status': 'SUCCESS', 'StackId': event['StackId'], 'RequestId': event['RequestId'],
            'LogicalResourceId': event['LogicalResourceId'], 'PhysicalResourceId': 'setting'}
    req = urllib.request.Request(event['ResponseURL'], data=json.dumps(body).encode(), method='PUT')
    req.add_header('content-type', '')
    urllib.request.urlopen(req).read()
`),
    });
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
        resources: [
          this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: parameterName.slice(1) }),
        ],
      })
    );
    const setting = new cdk.CustomResource(this, 'Setting', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdIntegSetting',
      properties: { Setting: process.env['FIXTURE_VERSION'] === 'v2' ? 'v2' : 'v1' },
    });
    setting.node.addDependency(handler);
  }
}
