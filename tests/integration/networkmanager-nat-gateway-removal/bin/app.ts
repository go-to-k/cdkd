#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NatGatewayRemovalStack } from '../lib/networkmanager-nat-gateway-removal-stack.ts';

const app = new cdk.App();
new NatGatewayRemovalStack(app, 'CdkdNatGatewayRemovalExample', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
