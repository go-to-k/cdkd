import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * `fail` renames `Policy` (a standalone inline policy: replaced create-first, its old copy deleted
 * at once, its new copy never listed in `supersededResources`), changes `Reader`, which depends on
 * `Policy` in both templates, then fails at `Gate`.
 * covers: AWS::IAM::RolePolicy
 * covers: AWS::IAM::Role
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class RollbackSplitInlinePolicyFailedReaderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';
    const root = `/cdkd-integ/${this.stackName}`;

    const holder = new iam.Role(this, 'Holder', {
      roleName: `${this.stackName}-holder`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const policy = new iam.CfnRolePolicy(this, 'Policy', {
      roleName: holder.roleName,
      policyName: `${this.stackName}-${fail ? 'p2' : 'p1'}`,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
      },
    });
    // Logical ids must stay as written: verify.sh matches cdkd output and state by them.
    policy.overrideLogicalId('Policy');

    const onEvent = new lambda.Function(this, 'OnEvent', {
      functionName: `${this.stackName}-on-event`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { ROOT: root },
      code: lambda.Code.fromInline(`
const {
  SSMClient, PutParameterCommand, DeleteParameterCommand, GetParameterCommand,
} = require('@aws-sdk/client-ssm');
const ssm = new SSMClient({});
exports.handler = async (event) => {
  if (event.ResourceProperties.Role === 'gate') {
    if (event.RequestType !== 'Delete' && event.ResourceProperties.Fail === 'yes') {
      throw new Error('cdkd-integ deliberate Gate failure');
    }
    return { PhysicalResourceId: 'gate' };
  }
  const at = process.env.ROOT + '/reader';
  if (event.RequestType === 'Delete') {
    try {
      await ssm.send(new DeleteParameterCommand({ Name: at }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
    }
    return { PhysicalResourceId: 'reader' };
  }
  if (event.RequestType === 'Update') {
    let blocked = true;
    try {
      await ssm.send(new GetParameterCommand({ Name: process.env.ROOT + '/block-reader' }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
      blocked = false;
    }
    if (blocked) throw new Error('cdkd-integ deliberate Reader update failure');
  }
  await ssm.send(new PutParameterCommand({
    Name: at, Value: event.ResourceProperties.Target, Type: 'String', Overwrite: true,
  }));
  return { PhysicalResourceId: 'reader' };
};
`),
    });
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParameter'],
        resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${root}/*`],
      })
    );
    const provider = new cr.Provider(this, 'Provider', { onEventHandler: onEvent });

    // Depends on Policy in both records, so its revert needs Policy's old copy re-created first.
    const reader = new cdk.CustomResource(this, 'Reader', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdSplitInlineReader',
      properties: { Role: 'reader', Target: fail ? 'c' : 'b' },
    });
    (reader.node.defaultChild as cdk.CfnResource).overrideLogicalId('Reader');
    reader.node.addDependency(policy);
    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdSplitInlineGate',
      properties: { Role: 'gate', Fail: fail ? 'yes' : 'no' },
    });
    gate.node.addDependency(policy);
    gate.node.addDependency(reader);
  }
}
