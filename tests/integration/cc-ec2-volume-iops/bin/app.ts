#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CcEc2VolumeIopsStack } from '../lib/cc-ec2-volume-iops-stack.ts';

const app = new cdk.App();
new CcEc2VolumeIopsStack(app, 'CdkdCcEc2VolumeIopsExample', {
  description: 'cdkd Cloud Control update and drift --revert of EBS volumes whose read model holds an undeclared Iops',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
