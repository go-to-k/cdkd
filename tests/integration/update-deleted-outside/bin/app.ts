#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { UpdateDeletedOutsideStack } from '../lib/update-deleted-outside-stack.ts';

const app = new cdk.App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};
new UpdateDeletedOutsideStack(app, 'CdkdUpdateDeletedOutsideExample', {
  description: 'cdkd failed UPDATE of a resource deleted outside cdkd integ',
  env,
});
if (process.env['CDKD_TEST_OBSERVER'] === 'true') {
  const observer = new cdk.Stack(app, 'CdkdDeletedObserverExample', { env });
  new s3.CfnBucket(observer, 'ObserverBucket');
  const vpc = new cdk.aws_ec2.CfnVPC(observer, 'Network', {
    cidrBlock: '10.0.0.0/16',
    tags: [{ key: 'Name', value: observer.stackName }],
  });
  const [first, second] = ['First', 'Second'].map((id, index) =>
    new cdk.aws_ec2.CfnSubnet(observer, id, {
      vpcId: vpc.ref,
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
      cidrBlock: `10.0.${index}.0/24`,
    })
  );
  const instance = new cdk.aws_ec2.CfnInstance(observer, 'Instance', {
    imageId: cdk.aws_ec2.MachineImage.latestAmazonLinux2023().getImage(observer).imageId,
    instanceType: 't3.nano',
    subnetId: second!.ref,
    sourceDestCheck: process.env['CDKD_TEST_REFRESH'] !== 'true',
    tags: [{ key: 'Name', value: observer.stackName }],
  });
  const gateway = new cdk.aws_ec2.CfnInternetGateway(observer, 'Gateway', {
    tags: [{ key: 'Name', value: observer.stackName }],
  });
  const attachment = new cdk.aws_ec2.CfnVPCGatewayAttachment(observer, 'Attachment', {
    vpcId: vpc.ref,
    internetGatewayId: gateway.ref,
  });
  const address = new cdk.aws_ec2.CfnEIP(observer, 'Address', {
    domain: 'vpc',
    instanceId: instance.ref,
    tags: [{ key: 'Name', value: observer.stackName }],
  });
  address.addDependency(attachment);
  new cdk.aws_ssm.CfnParameter(observer, 'AddressReader', {
    name: `/cdkd-integ/${observer.stackName}/address`,
    type: 'String',
    value: address.ref,
  });
  new cdk.aws_ssm.CfnParameter(observer, 'SharedZone', {
    name: `/cdkd-integ/${observer.stackName}/shared-zone`,
    type: 'String',
    value: `${first!.attrAvailabilityZoneId}/${instance.attrAvailabilityZone}/${instance.attrVpcId}`,
  });
  const guardrail = new cdk.aws_bedrock.CfnGuardrail(observer, 'Guardrail', {
    name: observer.stackName,
    blockedInputMessaging: 'blocked',
    blockedOutputsMessaging: 'blocked',
    wordPolicyConfig: { wordsConfig: [{ text: 'cdkd' }] },
  });
  const version = new cdk.aws_bedrock.CfnGuardrailVersion(observer, 'GuardrailVersion', {
    guardrailIdentifier: guardrail.attrGuardrailArn,
  });
  new cdk.aws_ssm.CfnParameter(observer, 'GuardrailReader', {
    name: `/cdkd-integ/${observer.stackName}/guardrail`,
    type: 'String',
    value: version.attrGuardrailId,
  });
  const role = new cdk.aws_iam.Role(observer, 'LookupRole', {
    assumedBy: new cdk.aws_iam.ServicePrincipal('lambda.amazonaws.com'),
  });
  const handler = new cdk.aws_lambda.CfnFunction(observer, 'LookupHandler', {
    handler: 'index.handler',
    runtime: 'nodejs22.x',
    role: role.roleArn,
    timeout: 30,
    code: {
      zipFile: `
const response = require('cfn-response');
exports.handler = (event, context) => {
  const prefix = context.invokedFunctionArn.split(':').slice(0, 5);
  prefix[2] = 'logs';
  const Arn = prefix.join(':') + ':log-group:/apps/${observer.stackName}:*';
  response.send(event, context, response.SUCCESS, { Arn }, Arn);
};`,
    },
  });
  new cdk.CfnCustomResource(observer, 'Lookup', { serviceToken: handler.attrArn });
  const peer = new cdk.aws_lambda.CfnFunction(observer, 'Peer', {
    handler: 'index.handler',
    runtime: 'nodejs22.x',
    role: role.roleArn,
    code: { zipFile: 'exports.handler = async () => true;' },
  });
  const release = new cdk.aws_lambda.CfnVersion(observer, 'Release', { functionName: handler.ref });
  new cdk.aws_lambda.CfnVersion(observer, 'PeerRelease', { functionName: peer.ref });
  new cdk.aws_ssm.CfnParameter(observer, 'ReleaseReader', {
    name: `/cdkd-integ/${observer.stackName}/release`,
    type: 'String',
    value: release.attrVersion,
  });
  const child = new cdk.NestedStack(observer, 'Source');
  child.nestedStackResource!.overrideLogicalId('Source');
  const group = new cdk.aws_logs.CfnLogGroup(child, 'ChildGroup', {
    logGroupName: `/apps/${observer.stackName}`,
    retentionInDays: 3,
  });
  new cdk.aws_ssm.CfnParameter(observer, 'FromChild', {
    name: `/cdkd-integ/${observer.stackName}/from-child`,
    type: 'String',
    value: `log=${group.attrArn}`,
  });
}
