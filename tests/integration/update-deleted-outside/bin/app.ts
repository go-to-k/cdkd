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
