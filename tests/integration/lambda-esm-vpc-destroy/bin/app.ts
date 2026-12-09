#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { LambdaEsmVpcDestroyStack } from '../lib/lambda-esm-vpc-destroy-stack.ts';

const app = new cdk.App();
new LambdaEsmVpcDestroyStack(app, 'CdkdLambdaEsmVpcDestroyExample', {
  description: 'cdkd Lambda VPC event source mapping destroy integ (#7934)',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
