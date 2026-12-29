#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { RollbackRespelledValuesStack } from '../lib/rollback-respelled-values-stack.ts';

const app = new cdk.App();
new RollbackRespelledValuesStack(app, 'CdkdRollbackRespelledValuesExample', {
  description: 'cdkd rollback of values AWS spells its own way integ probe',
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
