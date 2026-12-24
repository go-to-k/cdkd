import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** Callback style: `context.done()` ends the invocation. */
const NODE22 = `
const response = require('cfn-response');
const { SSMClient, PutParameterCommand } = require('@aws-sdk/client-ssm');
exports.handler = (event, context) => {
  const p = event.ResourceProperties;
  if (event.RequestType === 'Delete') {
    new SSMClient({}).send(new PutParameterCommand({
      Name: process.env.MARKER, Value: event.PhysicalResourceId, Type: 'String', Overwrite: true,
    })).then(
      () => response.send(event, context, response.SUCCESS, {}, event.PhysicalResourceId),
      () => response.send(event, context, response.FAILED, {}, event.PhysicalResourceId)
    );
    return;
  }
  const status = p.Fail === 'yes' ? response.FAILED : response.SUCCESS;
  response.send(event, context, status, { Echo: p.Value + '-é' }, 'cdkd-integ-node22');
};
`;

/** Node.js 24 has no `context.done`: the returned promise ends the invocation. */
const NODE24 = `
const response = require("./cfn-response");
const { SSMClient, PutParameterCommand } = require('@aws-sdk/client-ssm');
exports.handler = async (event, context) => {
  const p = event.ResourceProperties;
  if (event.RequestType === 'Delete') {
    await new SSMClient({}).send(new PutParameterCommand({
      Name: process.env.MARKER, Value: event.PhysicalResourceId, Type: 'String', Overwrite: true,
    }));
  }
  await response.send(event, context, response.SUCCESS, { Echo: p.Value + '-é' }, 'cdkd-integ-node24');
};
`;

const PYTHON = `
import os
import boto3
import cfnresponse


def handler(event, context):
    p = event["ResourceProperties"]
    physical_id = "cdkd-integ-python"
    if event["RequestType"] == "Delete":
        boto3.client("ssm").put_parameter(
            Name=os.environ["MARKER"], Value=event["PhysicalResourceId"], Type="String", Overwrite=True
        )
    if event["RequestType"] != "Delete" and p["Fail"] == "yes":
        cfnresponse.send(
            event, context, cfnresponse.FAILED, {}, physical_id, reason="cdkd-integ deliberate refusal"
        )
        return
    cfnresponse.send(event, context, cfnresponse.SUCCESS, {"Echo": p["Value"] + "-é"}, physical_id)
`;

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class InlineResponseModuleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const root = `/cdkd-integ/${this.stackName}`;
    const mode = process.env.CDKD_TEST_UPDATE;
    const version = mode === undefined ? 1 : 2;

    const handlers = [
      ['node22', lambda.Runtime.NODEJS_22_X, NODE22, '//'],
      ['node24', lambda.Runtime.NODEJS_24_X, NODE24, '//'],
      ['python', lambda.Runtime.PYTHON_3_13, PYTHON, '#'],
    ] as const;
    for (const [name, runtime, code, comment] of handlers) {
      const marker = `${root}/deleted/${name}`;
      const fn = new lambda.Function(this, `Fn${name}`, {
        functionName: `${this.stackName}-${name}`,
        runtime,
        handler: 'index.handler',
        timeout: cdk.Duration.seconds(60),
        environment: { MARKER: marker },
        // The version comment makes the update change the function's code too.
        code: lambda.Code.fromInline(`${code}${comment} version ${version}\n`),
      });
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['ssm:PutParameter'],
          resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${marker}`],
        })
      );
      const resource = new cdk.CustomResource(this, `Cr${name}`, {
        serviceToken: fn.functionArn,
        resourceType: 'Custom::CdkdInlineResponse',
        properties: {
          Value: `cdkd-integ-data-${version}`,
          Fail: mode === `fail-${name}` ? 'yes' : 'no',
        },
      });
      new ssm.StringParameter(this, `Reader${name}`, {
        parameterName: `${root}/echo/${name}`,
        stringValue: resource.getAttString('Echo'),
      });
    }

    new lambda.Function(this, 'FnPlain', {
      functionName: `${this.stackName}-plain`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        '// cfn-response is only named here\nexports.handler = async () => 1;\n'
      ),
    });
  }
}
