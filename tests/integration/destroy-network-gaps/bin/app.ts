#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DestroyNetworkGapsStack } from '../lib/destroy-network-gaps-stack.ts';

const app = new cdk.App();
new DestroyNetworkGapsStack(app, 'CdkdIntegDestroyNetworkGaps', {
  description:
    'Destroy order of VPC network attachments: egress-only IGW, VPC peering, TGW attachment, VGW attachment (issue #7208)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
