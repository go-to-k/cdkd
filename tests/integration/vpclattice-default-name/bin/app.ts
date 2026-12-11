#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { VpcLatticeDefaultNameStack } from '../lib/vpclattice-default-name-stack.ts';

const app = new cdk.App();
new VpcLatticeDefaultNameStack(app, 'CdkdVpcLatticeDefaultName', {
  description: 'cdkd VPC Lattice target group and service without a Name (issue #8063)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
