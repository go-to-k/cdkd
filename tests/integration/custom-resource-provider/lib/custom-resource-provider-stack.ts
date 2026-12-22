import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cr from 'aws-cdk-lib/custom-resources';

export class CustomResourceProviderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const onEventHandler = new lambda.Function(this, 'OnEvent', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
def handler(event, context):
    request_type = event.get('RequestType', '')
    print(f"OnEvent: {request_type}")
    if request_type == 'Delete':
        return {'IsComplete': True}
    return {
        'IsComplete': False,
        'Data': {'Message': 'Processing started'}
    }
`),
      timeout: cdk.Duration.seconds(30),
    });

    const isCompleteHandler = new lambda.Function(this, 'IsComplete', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
def handler(event, context):
    print(f"IsComplete check")
    # Issue #6853: echo the Timestamp this invocation was handed, so verify.sh
    # can tell a redeploy that re-ran the handler from one that skipped it.
    seen = (event.get('ResourceProperties') or {}).get('Timestamp', '')
    return {
        'IsComplete': True,
        'Data': {'Result': 'Async operation completed!', 'SeenTimestamp': seen}
    }
`),
      timeout: cdk.Duration.seconds(30),
    });

    const provider = new cr.Provider(this, 'Provider', {
      onEventHandler,
      isCompleteHandler,
    });

    // `Timestamp` must change on every synth: the phase 2 redeploy has to UPDATE this and re-run
    // the handler.
    const resource = new cdk.CustomResource(this, 'AsyncResource', {
      serviceToken: provider.serviceToken,
      properties: {
        Timestamp: Date.now().toString(),
      },
    });

    const managedParameterName = `/cdkd-integ/cr-delete-refusal/${id}`;

    // Toggle a property, never the resource's presence: a mode-gated resource is deleted by later
    // steps that omit the token.
    const refuseDelete = (process.env['CDKD_TEST_UPDATE'] ?? '').includes('cr-delete-fails');

    const refusalHandler = new lambda.Function(this, 'DeleteRefusalHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(60),
      environment: {
        PARAM_NAME: managedParameterName,
        REFUSE_DELETE: refuseDelete ? '1' : '0',
      },
      code: lambda.Code.fromInline(`
import os
import boto3

ssm = boto3.client('ssm')
PARAM_NAME = os.environ['PARAM_NAME']
REFUSE_DELETE = os.environ.get('REFUSE_DELETE', '0')


def handler(event, context):
    request_type = event.get('RequestType', '')
    physical_id = event.get('PhysicalResourceId') or PARAM_NAME
    # Issue #1866: record the StackId cdkd synthesized for this handler. It is
    # the ONLY handler-visible surface for that value.
    stack_id = event.get('StackId', '<absent>')
    print('DeleteRefusalHandler: request_type=' + request_type + ' refuse=' + REFUSE_DELETE)

    if request_type in ('Create', 'Update'):
        ssm.put_parameter(
            Name=PARAM_NAME, Value=stack_id, Type='String', Overwrite=True
        )
        return {
            'Status': 'SUCCESS',
            'PhysicalResourceId': PARAM_NAME,
            'Data': {'ObservedStackId': stack_id},
        }

    if request_type == 'Delete':
        if REFUSE_DELETE == '1':
            # Deliberately leave the parameter ALIVE and SAY SO. Before issue
            # #2054 cdkd recorded this exactly like a successful delete.
            #
            # The wording is chosen to match none of cdkd's transient-authz
            # signals, so the response is terminal on the first attempt rather
            # than re-invoking this handler.
            return {
                'Status': 'FAILED',
                'PhysicalResourceId': physical_id,
                'Reason': 'integ injection: the managed parameter was left in place on purpose',
            }
        try:
            ssm.delete_parameter(Name=PARAM_NAME)
        except ssm.exceptions.ParameterNotFound:
            pass
        return {'Status': 'SUCCESS', 'PhysicalResourceId': physical_id}

    return {'Status': 'SUCCESS', 'PhysicalResourceId': physical_id}
`),
    });

    refusalHandler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParameter'],
        // `managedParameterName` has a leading slash, which serves as the ARN's resource
        // separator.
        resources: [
          `arn:${cdk.Aws.PARTITION}:ssm:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:parameter${managedParameterName}`,
        ],
      })
    );

    // Keep this policy unreferenced: only cdkd's delete edge orders it after the custom resource,
    // which verify.sh checks.
    new iam.Policy(this, 'DeleteRefusalHandlerExtraGrants', {
      roles: [refusalHandler.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ['ssm:DeleteParameter'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:ssm:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:parameter${managedParameterName}`,
          ],
        }),
      ],
    });

    // verify.sh finds the state record by this `Custom::` type.
    new cdk.CustomResource(this, 'DeleteRefusalResource', {
      serviceToken: refusalHandler.functionArn,
      resourceType: 'Custom::CdkdDeleteRefusal',
      properties: {
        // Keep constant: a changing property would make every later deploy UPDATE this resource.
        ManagedParameter: managedParameterName,
      },
    });

    const autoDeleteBucket = new s3.Bucket(this, 'AutoDeleteBucket', {
      bucketName: `cdkd-integ-cr-autodelete-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      autoDeleteObjects: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'AutoDeleteBucketName', {
      value: autoDeleteBucket.bucketName,
      description: 'Bucket whose CDK autoDeleteObjects handler reads event.StackId',
    });

    new cdk.CfnOutput(this, 'ManagedParameterName', {
      value: managedParameterName,
      description: 'SSM parameter the delete-refusal custom resource manages',
    });

    new cdk.CfnOutput(this, 'ResourceResult', {
      value: resource.getAttString('Result'),
      description: 'Result from the async custom resource',
    });
  }
}
