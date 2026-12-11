#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CdkdVpcLatticeVpcAssociationSgStack } from '../lib/vpclattice-vpc-association-sg-stack.ts';

const app = new cdk.App();

new CdkdVpcLatticeVpcAssociationSgStack(app, 'CdkdVpcLatticeVpcAssociationSgExample', {
  description: 'cdkd VPC Lattice VPC association SecurityGroupIds removal refusal (issue #8037)',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
