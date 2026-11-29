#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RdsOptionGroupRevertStack } from '../lib/rds-option-group-revert-stack.ts';

const app = new cdk.App();
new RdsOptionGroupRevertStack(app, 'CdkdRdsOptionGroupRevertExample', {
  description:
    'cdkd drift --revert of an RDS option group whose read model lists non-modifiable and valueless settings integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
