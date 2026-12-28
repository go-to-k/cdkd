import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * `fail` renames `Upstream` (a role `Target` names), changes `Target`'s `Type` (its handler answers
 * the same physical id for either type, so `--replace` deletes the old copy first), renames
 * `Reader`, a role whose description reads `Target`'s id (replaced create-first), then fails at
 * `Gate`. The rollback cannot delete `Target`'s new copy first (its old properties name the
 * `Upstream` copy the deploy replaced), so it re-creates first and the old handler answers with
 * the live copy's id.
 * covers: AWS::IAM::Role
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class RollbackTypeChangeListedReaderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';

    const onEvent = new lambda.Function(this, 'OnEvent', {
      functionName: `${this.stackName}-on-event`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { TARGET_ID: `${this.stackName}-target` },
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  if (event.ResourceProperties.Role === 'gate') {
    if (event.RequestType !== 'Delete' && event.ResourceProperties.Fail === 'yes') {
      throw new Error('cdkd-integ deliberate Gate failure');
    }
    return { PhysicalResourceId: 'gate' };
  }
  return { PhysicalResourceId: process.env.TARGET_ID };
};
`),
    });
    const provider = new cr.Provider(this, 'Provider', { onEventHandler: onEvent });

    const assumeRolePolicyDocument = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole',
        },
      ],
    };
    // Logical ids must stay as written: verify.sh matches cdkd output and state by them.
    const upstream = new iam.CfnRole(this, 'Upstream', {
      roleName: `${this.stackName}-up-${fail ? '2' : '1'}`,
      assumeRolePolicyDocument,
    });
    upstream.overrideLogicalId('Upstream');

    const target = new cdk.CustomResource(this, 'Target', {
      serviceToken: provider.serviceToken,
      resourceType: fail ? 'Custom::CdkdTypeChangeNew' : 'Custom::CdkdTypeChangeOld',
      properties: { Role: 'target', Upstream: upstream.ref },
    });
    (target.node.defaultChild as cdk.CfnResource).overrideLogicalId('Target');

    const reader = new iam.CfnRole(this, 'Reader', {
      roleName: `${this.stackName}-reader-${fail ? '2' : '1'}`,
      description: `reads ${target.ref}`,
      assumeRolePolicyDocument,
    });
    reader.overrideLogicalId('Reader');

    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdTypeChangeGate',
      properties: { Role: 'gate', Fail: fail ? 'yes' : 'no' },
    });
    gate.node.addDependency(reader);
  }
}
