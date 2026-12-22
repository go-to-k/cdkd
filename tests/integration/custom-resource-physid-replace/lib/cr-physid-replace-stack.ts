import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class CrPhysidReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const root = `/cdkd-integ/${this.stackName}`;
    const onEvent = new lambda.Function(this, 'OnEvent', {
      functionName: `${this.stackName}-on-event`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { ROOT: root },
      code: lambda.Code.fromInline(`
const {
  SSMClient, PutParameterCommand, DeleteParameterCommand,
} = require('@aws-sdk/client-ssm');
const ssm = new SSMClient({});
exports.handler = async (event) => {
  const name = event.ResourceProperties.Name;
  if (event.ResourceProperties.Role === 'gate') {
    if (event.RequestType !== 'Delete' && event.ResourceProperties.Fail === 'yes') {
      throw new Error('cdkd-integ deliberate Gate failure');
    }
    return { PhysicalResourceId: 'gate' };
  }
  if (event.RequestType === 'Delete') {
    const id = event.PhysicalResourceId;
    try {
      await ssm.send(new DeleteParameterCommand({ Name: process.env.ROOT + '/res/' + id }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
    }
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/deleted/' + id, Value: name, Type: 'String', Overwrite: true,
    }));
    return { PhysicalResourceId: id };
  }
  // A Create refuses a name it already holds (Overwrite: false).
  await ssm.send(new PutParameterCommand({
    Name: process.env.ROOT + '/res/' + name, Value: name, Type: 'String',
    Overwrite: event.RequestType === 'Update',
  }));
  if (event.RequestType === 'Update') {
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/updated/' + name, Value: event.PhysicalResourceId,
      Type: 'String', Overwrite: true,
    }));
  }
  return { PhysicalResourceId: name, Data: { Name: name } };
};
`),
    });
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter'],
        resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${root}/*`],
      })
    );

    const provider = new cr.Provider(this, 'Provider', { onEventHandler: onEvent });
    const mode = process.env.CDKD_TEST_UPDATE;
    const version = mode === 'true' ? 2 : mode === 'fail' ? 3 : mode === 'rollback' ? 4 : 1;
    const res = new cdk.CustomResource(this, 'Res', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidReplace',
      properties: { Name: `${this.stackName}-name-${version}` },
    });
    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidGate',
      properties: { Role: 'gate', Fail: mode === 'fail' || mode === 'rollback' ? 'yes' : 'no' },
    });
    gate.node.addDependency(res);
  }
}
