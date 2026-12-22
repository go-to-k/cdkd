#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { TransitGatewayMeteringPolicyStack } from '../lib/ec2-transit-gateway-metering-policy-stack.ts';

const app = new cdk.App();
new TransitGatewayMeteringPolicyStack(app, 'CdkdTgwMeteringPolicyExample', {
  description: 'cdkd transit gateway metering policy integ (#8878)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
