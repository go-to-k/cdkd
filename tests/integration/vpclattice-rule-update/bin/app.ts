#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { VpcLatticeRuleUpdateStack } from '../lib/vpclattice-rule-update-stack.ts';

const app = new cdk.App();
new VpcLatticeRuleUpdateStack(app, 'CdkdVpcLatticeRuleUpdate', {
  description: 'cdkd VPC Lattice rule without headerMatches, priority update and revert (issue #8033)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
